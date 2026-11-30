package dev.laserweb.android;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ResolveInfo;
import android.graphics.Insets;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.List;

/**
 * LASERWEB for Android without root.
 *
 * The user grants this app one USB optical drive through Android's standard
 * USB permission prompt. The app claims the drive's Bulk-Only interface (which
 * detaches the kernel's usb-storage driver), starts the bundled laserwebd from
 * the app's native-library directory, and hands it the claimed usbfs
 * descriptor over a private abstract Unix socket. laserwebd serves the
 * LASERWEB player on 127.0.0.1 only. The player opens in a Custom Tab from the
 * installed browser, because Android WebView offers no cross-origin isolation
 * and therefore no SharedArrayBuffer; without a Custom Tabs browser it falls
 * back to the WebView.
 */
public final class MainActivity extends Activity {
    private static final String TAG = "LASERWEB";
    private static final String ACTION_USB_PERMISSION = "dev.laserweb.android.USB_PERMISSION";
    private static final int PORT = 8447;
    private static final String ORIGIN = "http://127.0.0.1:" + PORT;

    private UsbManager usb;
    private FrameLayout root;
    private WebView web;
    private TextView status;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;

    private UsbDeviceConnection connection;
    private UsbInterface claimed;
    private Process daemon;
    private boolean playerReady;
    private boolean pageLoaded;

    private final BroadcastReceiver permissionReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!ACTION_USB_PERMISSION.equals(intent.getAction())) {
                return;
            }
            @SuppressWarnings("deprecation")
            UsbDevice device = intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
            if (device != null && intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)) {
                openDrive(device);
            } else {
                show("LASERWEB needs permission to use the optical drive.\n\nReopen the app to ask again.");
            }
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        usb = getSystemService(UsbManager.class);

        root = new FrameLayout(this);
        root.setBackgroundColor(0xff000000);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsets.CONSUMED;
        });

        status = new TextView(this);
        status.setTextColor(0xffd8d8d8);
        status.setTextSize(18);
        status.setGravity(Gravity.CENTER);
        status.setPadding(64, 64, 64, 64);
        status.setOnClickListener(view -> {
            if (playerReady) {
                openPlayer();
            }
        });

        root.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        IntentFilter filter = new IntentFilter(ACTION_USB_PERMISSION);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(permissionReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(permissionReceiver, filter);
        }
        findDrive();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (connection == null) {
            findDrive();
        }
    }

    @Override
    protected void onDestroy() {
        unregisterReceiver(permissionReceiver);
        stopService(new Intent(this, DriveService.class));
        if (daemon != null) {
            daemon.destroy();
        }
        if (connection != null) {
            if (claimed != null) {
                connection.releaseInterface(claimed);
            }
            connection.close();
        }
        if (web != null) {
            web.destroy();
        }
        super.onDestroy();
    }

    private void findDrive() {
        for (UsbDevice device : usb.getDeviceList().values()) {
            if (bulkOnlyInterface(device) == null) {
                continue;
            }
            if (usb.hasPermission(device)) {
                openDrive(device);
                return;
            }
            Intent intent = new Intent(ACTION_USB_PERMISSION).setPackage(getPackageName());
            PendingIntent pending = PendingIntent.getBroadcast(this, 0, intent,
                    PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            show("Allow LASERWEB to use " + label(device) + "…");
            usb.requestPermission(device, pending);
            return;
        }
        show("Connect a USB DVD or Blu-ray drive.");
    }

    private static UsbInterface bulkOnlyInterface(UsbDevice device) {
        for (int i = 0; i < device.getInterfaceCount(); i++) {
            UsbInterface candidate = device.getInterface(i);
            if (candidate.getInterfaceClass() == UsbConstants.USB_CLASS_MASS_STORAGE
                    && candidate.getInterfaceSubclass() == 0x06
                    && candidate.getInterfaceProtocol() == 0x50) {
                return candidate;
            }
        }
        return null;
    }

    private static String label(UsbDevice device) {
        String product = device.getProductName();
        return product == null || product.isEmpty() ? "the optical drive" : product;
    }

    private void openDrive(UsbDevice device) {
        if (connection != null) {
            return;
        }
        UsbInterface target = bulkOnlyInterface(device);
        if (target == null) {
            show("That USB device is not a Bulk-Only optical drive.");
            return;
        }
        UsbEndpoint in = null;
        UsbEndpoint out = null;
        for (int i = 0; i < target.getEndpointCount(); i++) {
            UsbEndpoint endpoint = target.getEndpoint(i);
            if (endpoint.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) {
                continue;
            }
            if (endpoint.getDirection() == UsbConstants.USB_DIR_IN) {
                in = endpoint;
            } else {
                out = endpoint;
            }
        }
        if (in == null || out == null) {
            show("The drive did not report its bulk endpoints.");
            return;
        }
        UsbDeviceConnection opened = usb.openDevice(device);
        if (opened == null) {
            show("Android could not open the drive.");
            return;
        }
        if (!opened.claimInterface(target, true)) {
            opened.close();
            show("Android could not claim the drive.");
            return;
        }
        connection = opened;
        claimed = target;
        show("Starting LASERWEB for " + label(device) + "…");
        startDaemon(target.getId(), in.getAddress(), out.getAddress());
    }

    private void startDaemon(int iface, int in, int out) {
        final String message = "laserweb-usbfs-v1 iface=" + iface + " in=" + in + " out=" + out + "\n";
        new Thread(() -> {
            LocalServerSocket server = null;
            try {
                String name = "laserweb-usbfs-" + randomHex(16);
                server = new LocalServerSocket(name);
                String executable = getApplicationInfo().nativeLibraryDir + "/liblaserwebd.so";
                ProcessBuilder builder = new ProcessBuilder(executable,
                        "-listen", "127.0.0.1:" + PORT,
                        "-dev-http",
                        "-trusted-home-auto-pair",
                        "-drive-usbfs-socket", name,
                        "-max-data-in", "65536");
                builder.directory(getFilesDir());
                builder.redirectErrorStream(true);
                daemon = builder.start();
                pumpDaemonOutput(daemon);

                LocalSocket peer = server.accept();
                if (peer.getPeerCredentials().getUid() != android.os.Process.myUid()) {
                    peer.close();
                    throw new IOException("unexpected handoff peer");
                }
                ParcelFileDescriptor descriptor = ParcelFileDescriptor.fromFd(connection.getFileDescriptor());
                peer.setFileDescriptorsForSend(new FileDescriptor[] {descriptor.getFileDescriptor()});
                OutputStream stream = peer.getOutputStream();
                stream.write(message.getBytes(StandardCharsets.US_ASCII));
                stream.flush();
                descriptor.close();
                peer.close();
            } catch (IOException e) {
                Log.e(TAG, "start laserwebd", e);
                show("LASERWEB could not start: " + e.getMessage());
            } finally {
                if (server != null) {
                    try {
                        server.close();
                    } catch (IOException ignored) {
                    }
                }
            }
        }, "laserweb-handoff").start();
    }

    private void pumpDaemonOutput(Process process) {
        new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    Log.i(TAG, "laserwebd: " + line);
                    if (line.startsWith("LASERWEB ") && line.contains(ORIGIN)) {
                        runOnUiThread(this::playerStarted);
                    }
                }
                int code = process.waitFor();
                Log.w(TAG, "laserwebd exited with " + code);
                playerReady = false;
                show("The LASERWEB drive service stopped (" + code + ").\n\nReconnect the drive and reopen the app.");
            } catch (IOException | InterruptedException e) {
                Log.e(TAG, "laserwebd output", e);
            }
        }, "laserwebd-output").start();
    }

    private void playerStarted() {
        playerReady = true;
        startForegroundService(new Intent(this, DriveService.class));
        openPlayer();
    }

    private void openPlayer() {
        String browser = customTabsBrowser();
        if (browser == null) {
            loadWebView();
            return;
        }
        // ?immersive=1: the page goes fullscreen on the first tap, hiding the
        // Custom Tab toolbar that Chrome otherwise always shows.
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(ORIGIN + "/?immersive=1"));
        Bundle session = new Bundle();
        session.putBinder("android.support.customtabs.extra.SESSION", null);
        intent.putExtras(session);
        intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", 0xff000000);
        intent.putExtra("androidx.browser.customtabs.extra.COLOR_SCHEME", 2);
        intent.putExtra("android.support.customtabs.extra.TITLE_VISIBILITY", 1);
        intent.setPackage(browser);
        show("LASERWEB is ready.\n\nTap to open the player.");
        startActivity(intent);
    }

    private String customTabsBrowser() {
        List<ResolveInfo> services = getPackageManager().queryIntentServices(
                new Intent("android.support.customtabs.action.CustomTabsService"), 0);
        String fallback = null;
        for (ResolveInfo service : services) {
            String name = service.serviceInfo.packageName;
            if ("com.android.chrome".equals(name)) {
                return name;
            }
            if (fallback == null) {
                fallback = name;
            }
        }
        return fallback;
    }

    private void loadWebView() {
        if (pageLoaded) {
            return;
        }
        pageLoaded = true;
        createWebView();
        status.setVisibility(View.GONE);
        web.loadUrl(ORIGIN + "/");
    }

    /**
     * Creates the fallback WebView only when no Custom Tabs browser exists, so
     * the normal path leaves no WebView profile in the app's data directory.
     */
    private void createWebView() {
        web = new WebView(this);
        web.setBackgroundColor(0xff000000);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        WebView.setWebContentsDebuggingEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Keep the WebView on the local player.
                return !request.getUrl().toString().startsWith(ORIGIN + "/");
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                enterFullscreen(view, callback);
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen();
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                Log.i(TAG, "page: " + message.message());
                return true;
            }
        });
        root.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void show(String text) {
        runOnUiThread(() -> {
            status.setText(text);
            status.setVisibility(View.VISIBLE);
        });
    }

    private void enterFullscreen(View view, WebChromeClient.CustomViewCallback callback) {
        if (fullscreenView != null) {
            callback.onCustomViewHidden();
            return;
        }
        fullscreenView = view;
        fullscreenCallback = callback;
        root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.setVisibility(View.GONE);
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller != null) {
            controller.hide(WindowInsets.Type.systemBars());
            controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        }
    }

    private void exitFullscreen() {
        if (fullscreenView == null) {
            return;
        }
        root.removeView(fullscreenView);
        fullscreenView = null;
        web.setVisibility(View.VISIBLE);
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller != null) {
            controller.show(WindowInsets.Type.systemBars());
        }
        if (fullscreenCallback != null) {
            fullscreenCallback.onCustomViewHidden();
            fullscreenCallback = null;
        }
    }

    private static String randomHex(int bytes) {
        byte[] random = new byte[bytes];
        new SecureRandom().nextBytes(random);
        StringBuilder builder = new StringBuilder(bytes * 2);
        for (byte b : random) {
            builder.append(String.format("%02x", b & 0xff));
        }
        return builder.toString();
    }
}
