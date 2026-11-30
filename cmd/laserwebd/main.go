package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"laserweb/internal/control"
	"laserweb/internal/deviceidentity"
	"laserweb/internal/drive"
	"laserweb/internal/processsecurity"
	"laserweb/internal/scsi"
	"laserweb/internal/server"
	"laserweb/internal/sgio"
	"laserweb/internal/transport"
	"laserweb/internal/usbfs"
)

const (
	fakeSectors             = 256
	defaultMaxDataIn        = 128 * 1024
	maxDevelopmentImageSize = 64 * 1024 * 1024
)

type config struct {
	listen              string
	origin              string
	certFile            string
	keyFile             string
	pairCode            string
	pairCodeSet         bool
	trustedHomeAutoPair bool
	devHTTP             bool
	tlsProxy            bool
	devImage            string
	devMedia            string
	browserDebugListen  string

	maxDataIn         uint64
	physicalReadBytes uint64
	drive             deviceidentity.ConfiguredDrive
	usbfsSocket       string
}

// physical reports whether any physical-drive backend is configured.
func (c config) physical() bool {
	return c.drive.Physical() || c.usbfsSocket != ""
}

func main() {
	cfg, err := parseConfig(os.Args[1:])
	if err != nil {
		slog.Error("invalid daemon configuration", "error", err)
		os.Exit(2)
	}
	if err := run(cfg); err != nil {
		slog.Error("laserweb stopped", "error", err)
		os.Exit(1)
	}
}

func parseConfig(arguments []string) (config, error) {
	var cfg config
	flags := flag.NewFlagSet("laserwebd", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&cfg.listen, "listen", "127.0.0.1:8443", "literal IP and TCP port to listen on")
	flags.StringVar(&cfg.origin, "origin", "", "canonical browser origin, such as https://laserweb.example.net:8443")
	flags.StringVar(&cfg.certFile, "tls-cert", "", "PEM TLS certificate chain")
	flags.StringVar(&cfg.keyFile, "tls-key", "", "PEM TLS private key")
	flags.StringVar(&cfg.pairCode, "pair-code", "", "one-use pairing code (generated when omitted)")
	flags.BoolVar(&cfg.trustedHomeAutoPair, "trusted-home-auto-pair", false, "allow any same-origin client to create a session without a pairing code")
	flags.BoolVar(&cfg.devHTTP, "dev-http", false, "allow plain HTTP on an explicit loopback IP only")
	flags.BoolVar(&cfg.tlsProxy, "tls-proxy", false, "serve plain HTTP on a loopback listener behind a TLS-terminating reverse proxy on this host; the -origin stays https")
	flags.StringVar(&cfg.devImage, "dev-image", "", "loopback development only: exact sector-image path for the fake drive")
	flags.StringVar(&cfg.devMedia, "dev-media", "dvd", "development image medium: dvd or bluray")
	flags.Uint64Var(&cfg.maxDataIn, "max-data-in", defaultMaxDataIn, "physical mode: maximum bytes per logical request")
	flags.Uint64Var(&cfg.physicalReadBytes, "physical-read-bytes", 0, "physical mode: split logical READs into this many bytes per drive command (0 disables)")
	flags.StringVar(&cfg.drive.ByIDPath, "drive-by-id", "", "physical mode: exact /dev/disk/by-id name")
	flags.StringVar(&cfg.drive.BSGPath, "drive-bsg", "", "physical mode: exact /dev/bsg/H:C:T:L node, for kernels without sr/sg (ChromeOS Linux)")
	flags.StringVar(&cfg.drive.SGPath, "drive-sg", "", "physical mode: exact /dev/sgN node, for kernels with sg but no sr (Android)")
	flags.StringVar(&cfg.usbfsSocket, "drive-usbfs-socket", "", "physical mode: abstract Unix socket on which the parent Android app hands over its claimed USB drive")
	flags.StringVar(&cfg.drive.Vendor, "drive-vendor", "", "physical mode: optional exact sysfs vendor")
	flags.StringVar(&cfg.drive.Model, "drive-model", "", "physical mode: optional exact sysfs model")
	flags.StringVar(&cfg.drive.Revision, "drive-revision", "", "physical mode: optional exact sysfs revision")
	flags.StringVar(&cfg.drive.SysfsPath, "drive-sysfs", "", "physical mode: optional exact canonical sysfs device path")
	addBrowserDebugFlags(flags, &cfg)
	if err := flags.Parse(arguments); err != nil {
		return config{}, err
	}
	if flags.NArg() != 0 {
		return config{}, errors.New("positional arguments are not accepted")
	}
	physicalFlag := false
	devImageFlag := false
	devMediaFlag := false
	flags.Visit(func(candidate *flag.Flag) {
		switch candidate.Name {
		case "max-data-in", "physical-read-bytes", "drive-by-id", "drive-bsg", "drive-sg", "drive-usbfs-socket", "drive-vendor", "drive-model", "drive-revision", "drive-sysfs":
			physicalFlag = true
		case "dev-image":
			devImageFlag = true
		case "dev-media":
			devMediaFlag = true
		case "pair-code":
			cfg.pairCodeSet = true
		}
	})
	if cfg.trustedHomeAutoPair && cfg.pairCodeSet {
		return config{}, errors.New("-trusted-home-auto-pair and -pair-code are mutually exclusive")
	}
	if !cfg.physical() && physicalFlag {
		return config{}, errors.New("physical-drive flags require a nonempty -drive-by-id, -drive-bsg, -drive-sg or -drive-usbfs-socket")
	}
	if cfg.usbfsSocket != "" && cfg.drive != (deviceidentity.ConfiguredDrive{}) {
		return config{}, errors.New("-drive-usbfs-socket excludes the other drive and sysfs constraint flags")
	}
	if devImageFlag && cfg.devImage == "" {
		return config{}, errors.New("-dev-image requires a nonempty path")
	}
	if cfg.devMedia != "dvd" && cfg.devMedia != "bluray" {
		return config{}, errors.New("-dev-media must be dvd or bluray")
	}
	if devMediaFlag && cfg.devImage == "" {
		return config{}, errors.New("-dev-media requires -dev-image")
	}
	if cfg.devImage != "" && cfg.physical() {
		return config{}, errors.New("-dev-image and a physical drive are mutually exclusive")
	}
	return cfg, nil
}

func run(cfg config) error {
	if err := validateConfig(&cfg); err != nil {
		return err
	}
	if cfg.pairCode == "" {
		generated, err := randomPairCode()
		if err != nil {
			return err
		}
		cfg.pairCode = generated
	}

	maxDataIn := uint32(defaultMaxDataIn)
	var generation control.Generation
	var err error
	var device transport.Executor
	var leasedDevice transport.Broker
	deviceInfo := server.DeviceInfo{
		Backend: "fake", Vendor: "LASERWEB", Model: "DETERMINISTIC FAKE",
		MaxDataInBytes: maxDataIn, Fake: true,
	}
	if !cfg.physical() {
		generation, err = randomGeneration()
		if err != nil {
			return err
		}
		image := fakeImage(fakeSectors)
		if cfg.devImage != "" {
			image, err = loadDevelopmentImage(cfg.devImage)
			if err != nil {
				return err
			}
		}
		fake, err := scsi.NewFakeDevice(image)
		clear(image)
		if err != nil {
			return err
		}
		if cfg.devMedia == "bluray" {
			if err := fake.SetCurrentProfile(0x40); err != nil {
				return err
			}
		}
		device = fake
	} else {
		var physical physicalAdapter
		if cfg.usbfsSocket != "" {
			if err := processsecurity.CheckAndroidApp(); err != nil {
				return fmt.Errorf("refuse privileged physical-mode daemon: %w", err)
			}
			usbDevice, info, err := openUSBFSDrive(cfg.usbfsSocket, uint32(cfg.maxDataIn))
			if err != nil {
				return err
			}
			physical, deviceInfo = usbDevice, info
		} else {
			if err := processsecurity.CheckCurrent(); err != nil {
				return fmt.Errorf("refuse privileged physical-mode daemon: %w", err)
			}
			sgDevice, identity, err := openPhysicalDrive(cfg.drive)
			if err != nil {
				return err
			}
			physical, deviceInfo = sgDevice, physicalDeviceInfo(identity, uint32(cfg.maxDataIn))
		}
		defer func() {
			if closeErr := physical.Close(); closeErr != nil {
				slog.Error("close physical drive", "error", closeErr)
			}
		}()
		maxDataIn = uint32(cfg.maxDataIn)
		deviceMachine, err := scsi.NewMachine(maxDataIn)
		if err != nil {
			return err
		}
		leasedDevice, err = newLeasedDriveWithReadLimit(deviceMachine, physical, rand.Reader, uint32(cfg.physicalReadBytes))
		if err != nil {
			return err
		}
	}

	machine, err := scsi.NewMachine(maxDataIn)
	if err != nil {
		return err
	}
	if !generation.IsZero() {
		if err := machine.BeginCandidate(scsi.Generation(generation)); err != nil {
			return err
		}
	}
	store, err := control.New(control.Options{
		PairCode: cfg.pairCode, Origin: cfg.origin, Generation: generation,
		AllowZeroGeneration: leasedDevice != nil, Random: rand.Reader,
	})
	if err != nil {
		return err
	}
	socket, err := transport.New(transport.Options{
		Origin: cfg.origin, Store: store, Machine: machine, Device: device, Broker: leasedDevice,
		Random: rand.Reader, DevHTTP: cfg.devHTTP,
	})
	if err != nil {
		return err
	}
	application, err := server.New(server.Options{
		Origin: cfg.origin, Store: store, Socket: socket, Device: deviceInfo, DevHTTP: cfg.devHTTP,
		TrustedHomeAutoPair: cfg.trustedHomeAutoPair,
		BrowserDebugListen:  cfg.browserDebugListen,
	})
	if err != nil {
		return err
	}
	defer application.Close()

	handler := application.Handler()
	if cfg.tlsProxy {
		handler = behindTLSProxy(handler)
	}
	httpServer := &http.Server{
		Addr:              cfg.listen,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 * 1024,
		// ReadTimeout and WriteTimeout remain zero because their connection
		// deadlines survive HTTP/1.1 WebSocket hijacking. Body/message limits
		// and per-WebSocket operation deadlines are enforced by handlers.
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			NextProtos: []string{"http/1.1"},
		},
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	listener, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", cfg.listen, err)
	}
	defer listener.Close()
	result := make(chan error, 1)
	go func() {
		if cfg.devHTTP || cfg.tlsProxy {
			result <- httpServer.Serve(listener)
			return
		}
		result <- httpServer.ServeTLS(listener, cfg.certFile, cfg.keyFile)
	}()

	writeStartupNotice(os.Stderr, deviceInfo.Backend, cfg)

	select {
	case err := <-result:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownContext, cancelHTTP := context.WithTimeout(context.Background(), 5*time.Second)
		if err := httpServer.Shutdown(shutdownContext); err != nil {
			cancelHTTP()
			return fmt.Errorf("HTTP shutdown: %w", err)
		}
		cancelHTTP()
		socketContext, cancelSockets := context.WithTimeout(context.Background(), 2*time.Second)
		socket.Shutdown(socketContext)
		cancelSockets()
		return nil
	}
}

func physicalDeviceInfo(identity deviceidentity.Identity, maxDataIn uint32) server.DeviceInfo {
	vendor := identity.Vendor
	if vendor == "" {
		vendor = "CONFIGURED"
	}
	model := identity.Model
	if model == "" {
		// A by-id basename commonly contains a hardware serial number. Keep the
		// browser-visible fallback deliberately opaque.
		model = "CONFIGURED OPTICAL DRIVE"
	}
	return server.DeviceInfo{
		Backend: "sgio", Vendor: vendor, Model: model, MaxDataInBytes: maxDataIn,
	}
}

func validateConfig(cfg *config) error {
	if cfg.trustedHomeAutoPair && (cfg.pairCodeSet || cfg.pairCode != "") {
		return errors.New("-trusted-home-auto-pair and -pair-code are mutually exclusive")
	}
	if cfg.pairCode != "" && (len(cfg.pairCode) < 16 || len(cfg.pairCode) > 128) {
		return errors.New("explicit pairing code must contain 16 to 128 characters")
	}
	if cfg.devImage != "" && cfg.physical() {
		return errors.New("-dev-image and a physical drive are mutually exclusive")
	}
	if cfg.devMedia == "" {
		cfg.devMedia = "dvd"
	}
	if cfg.devMedia != "dvd" && cfg.devMedia != "bluray" {
		return errors.New("development media must be dvd or bluray")
	}
	if cfg.devMedia != "dvd" && cfg.devImage == "" {
		return errors.New("non-DVD development media requires -dev-image")
	}
	host, _, err := net.SplitHostPort(cfg.listen)
	if err != nil {
		return fmt.Errorf("listen must include a literal IP and port: %w", err)
	}
	listenIP := net.ParseIP(host)
	if listenIP == nil || listenIP.IsUnspecified() {
		return errors.New("listen address must be an explicit, non-wildcard IP")
	}
	if !listenIP.IsLoopback() && !listenIP.IsPrivate() && !listenIP.IsLinkLocalUnicast() {
		return errors.New("listen address must be loopback, private, or link-local")
	}
	if cfg.devHTTP && !listenIP.IsLoopback() {
		return errors.New("dev HTTP is restricted to a loopback listener")
	}
	if cfg.tlsProxy && (cfg.devHTTP || !listenIP.IsLoopback()) {
		return errors.New("-tls-proxy requires a loopback listener and excludes -dev-http")
	}
	if cfg.devImage != "" && !cfg.devHTTP {
		return errors.New("-dev-image is restricted to loopback development HTTP")
	}
	if cfg.origin == "" {
		if !cfg.devHTTP {
			return errors.New("-origin is required for TLS mode")
		}
		cfg.origin = "http://" + cfg.listen
	}
	parsed, err := url.Parse(cfg.origin)
	if err != nil || parsed.Host == "" || parsed.Path != "" || parsed.RawPath != "" || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || parsed.User != nil || parsed.Opaque != "" {
		return errors.New("origin must contain only an absolute scheme and host")
	}
	if cfg.devHTTP {
		if parsed.Scheme != "http" {
			return errors.New("dev HTTP origin must use http")
		}
		originIP := net.ParseIP(parsed.Hostname())
		if originIP == nil || !originIP.IsLoopback() {
			return errors.New("dev HTTP origin must use a literal loopback IP")
		}
		if cfg.certFile != "" || cfg.keyFile != "" {
			return errors.New("TLS certificate flags do not apply to dev HTTP")
		}
	} else {
		if parsed.Scheme != "https" {
			return errors.New("supported home mode requires an https origin")
		}
		if cfg.tlsProxy {
			if cfg.certFile != "" || cfg.keyFile != "" {
				return errors.New("TLS certificate flags belong to the reverse proxy in -tls-proxy mode")
			}
		} else if cfg.certFile == "" || cfg.keyFile == "" {
			return errors.New("TLS mode requires both -tls-cert and -tls-key")
		}
	}
	if cfg.usbfsSocket != "" && !usbfs.ValidSocketName(cfg.usbfsSocket) {
		return errors.New("-drive-usbfs-socket must be 16 to 96 lowercase letters, digits, '-' or '.'")
	}
	if cfg.physical() {
		if cfg.drive.Physical() {
			if err := deviceidentity.ValidateConfigured(cfg.drive); err != nil {
				return err
			}
		}
		if cfg.maxDataIn < uint64(scsi.LogicalBlockSize) || cfg.maxDataIn > uint64(scsi.MaxDataIn) ||
			cfg.maxDataIn%uint64(scsi.LogicalBlockSize) != 0 {
			return errors.New("maximum data-in must be a whole-sector size between 2048 and 524288 bytes")
		}
		if cfg.physicalReadBytes != 0 && (cfg.physicalReadBytes < uint64(scsi.LogicalBlockSize) ||
			cfg.physicalReadBytes > cfg.maxDataIn || cfg.physicalReadBytes%uint64(scsi.LogicalBlockSize) != 0) {
			return errors.New("physical READ size must be a whole-sector size between 2048 and maximum data-in")
		}
	}
	return nil
}

func writeStartupNotice(writer io.Writer, backend string, cfg config) {
	fmt.Fprintf(writer, "LASERWEB %s drive: %s\n", backend, cfg.origin)
	if cfg.trustedHomeAutoPair {
		fmt.Fprintf(writer, "WARNING: trusted-home auto-pair is enabled; any client that can reach %s can obtain drive access.\n", cfg.origin)
		return
	}
	fmt.Fprintf(writer, "One-use pairing code (expires in 5 minutes): %s\n", cfg.pairCode)
}

func loadDevelopmentImage(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open development image: %w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat development image: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("development image must be a regular file")
	}
	if info.Size() <= 0 || info.Size() > maxDevelopmentImageSize ||
		info.Size()%int64(scsi.LogicalBlockSize) != 0 {
		return nil, fmt.Errorf("development image must contain whole 2048-byte sectors and be at most %d bytes", maxDevelopmentImageSize)
	}
	image := make([]byte, int(info.Size()))
	if _, err := io.ReadFull(file, image); err != nil {
		clear(image)
		return nil, fmt.Errorf("read development image: %w", err)
	}
	var trailing [1]byte
	count, trailingErr := file.Read(trailing[:])
	if count != 0 || !errors.Is(trailingErr, io.EOF) {
		clear(image)
		return nil, errors.New("development image changed while it was read")
	}
	return image, nil
}

func openPhysicalDrive(config deviceidentity.ConfiguredDrive) (*sgio.Device, deviceidentity.Identity, error) {
	resolver, err := deviceidentity.NewHost()
	if err != nil {
		return nil, deviceidentity.Identity{}, fmt.Errorf("initialize device resolver: %w", err)
	}
	file, identity, err := resolver.OpenConfigured(config)
	if err != nil {
		return nil, deviceidentity.Identity{}, fmt.Errorf("open configured optical drive: %w", err)
	}
	adopt := sgio.Adopt
	if config.BSGPath != "" {
		adopt = sgio.AdoptBSG
	}
	device, err := adopt(file)
	if err != nil {
		return nil, deviceidentity.Identity{}, fmt.Errorf("adopt configured optical drive: %w", err)
	}
	return device, identity, nil
}

func randomPairCode() (string, error) {
	// Three random bytes: five base32 characters, quick to type on the host
	// console. The code is single use, rate limited, and expires (internal/control).
	raw := make([]byte, 3)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("create pairing code: %w", err)
	}
	return strings.TrimRight(base32.StdEncoding.EncodeToString(raw), "="), nil
}

func randomGeneration() (control.Generation, error) {
	var generation control.Generation
	for generation.IsZero() {
		if _, err := rand.Read(generation[:]); err != nil {
			return generation, fmt.Errorf("create media generation: %w", err)
		}
	}
	return generation, nil
}

func fakeImage(sectors int) []byte {
	image := make([]byte, sectors*int(scsi.LogicalBlockSize))
	for sector := range sectors {
		block := image[sector*int(scsi.LogicalBlockSize) : (sector+1)*int(scsi.LogicalBlockSize)]
		binary.BigEndian.PutUint32(block[:4], uint32(sector))
		for offset := 4; offset < len(block); offset++ {
			block[offset] = byte((sector + offset) % 251)
		}
	}
	return image
}

// behindTLSProxy serves -tls-proxy mode. The browser's TLS session ends at a
// reverse proxy on this host (HAProxy with OpenSSL on the Raspberry Pi 1 bench
// fixture, whose single ARMv6 core cannot run Go's pure-software ChaCha20 at
// disc bitrates). The proxy forwards the same bytes to this loopback-only
// listener, so Host and Origin are unchanged and the origin checks still
// apply. Mark each request as having arrived over TLS for the HTTPS-only
// handlers.
func behindTLSProxy(next http.Handler) http.Handler {
	state := &tls.ConnectionState{Version: tls.VersionTLS13, HandshakeComplete: true}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.TLS = state
		next.ServeHTTP(w, r)
	})
}

// physicalAdapter is a drive backend the leased-drive broker can own.
type physicalAdapter interface {
	drive.Adapter
	Close() error
}

// openUSBFSDrive receives the drive the parent Android app claimed, and
// requires it to answer INQUIRY as an optical (PDT 5) device.
func openUSBFSDrive(socket string, maxDataIn uint32) (*usbfs.Device, server.DeviceInfo, error) {
	device, err := usbfs.Receive(socket)
	if err != nil {
		return nil, server.DeviceInfo{}, err
	}
	deviceType, vendor, product, err := device.Inquiry()
	if err != nil {
		_ = device.Close()
		return nil, server.DeviceInfo{}, fmt.Errorf("identify USB drive: %w", err)
	}
	if deviceType != 5 {
		_ = device.Close()
		return nil, server.DeviceInfo{}, fmt.Errorf("USB device is not an optical drive (PDT %d)", deviceType)
	}
	// A drive just attached reports one-time UNIT ATTENTION conditions and
	// spins up; clear them before the browser's first session can see them.
	attentions, err := device.SettleAfterAttach(20 * time.Second)
	if err != nil {
		_ = device.Close()
		return nil, server.DeviceInfo{}, fmt.Errorf("settle USB drive: %w", err)
	}
	if attentions > 0 {
		fmt.Fprintf(os.Stderr, "USB drive reported %d unit attention condition(s) after attach; cleared before serving\n", attentions)
	}
	if vendor == "" {
		vendor = "CONFIGURED"
	}
	if product == "" {
		product = "CONFIGURED OPTICAL DRIVE"
	}
	return device, server.DeviceInfo{
		Backend: "usbfs", Vendor: vendor, Model: product, MaxDataInBytes: maxDataIn,
	}, nil
}
