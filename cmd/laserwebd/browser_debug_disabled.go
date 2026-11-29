//go:build !laserweb_debug

package main

import "flag"

func addBrowserDebugFlags(_ *flag.FlagSet, _ *config) {}
