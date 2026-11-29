//go:build laserweb_debug

package main

import "flag"

func addBrowserDebugFlags(flags *flag.FlagSet, cfg *config) {
	flags.StringVar(&cfg.browserDebugListen, "browser-debug-listen", "127.0.0.1:9325", "debug builds only: loopback browser command endpoint (empty disables it)")
}
