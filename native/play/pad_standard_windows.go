//go:build !amd64

package main

// The pinned driver is for native Windows x64 only.
func (s inputSetup) optionsValid() bool      { return s.Mode != "pad" }
func (inputSetup) extraProbe() func() string { return nil }
func viiperStatus() string                   { return "unsupported" }
func (setup inputSetup) openPad(game surface, _ <-chan struct{}, _ *bool) (device, string) {
	return nil, "invalid"
}
