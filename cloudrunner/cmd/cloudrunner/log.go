package main

import (
	"io"
	"log/slog"
	"os"
)

// setUpLog writes one JSON object per line, with the names that log services
// read, as the API does. log.Printf lines have the severity INFO.
func setUpLog(w io.Writer) {
	slog.SetDefault(slog.New(slog.NewJSONHandler(w, &slog.HandlerOptions{
		ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
			if len(groups) > 0 {
				return a
			}
			switch a.Key {
			case slog.MessageKey:
				a.Key = "message"
			case slog.LevelKey:
				a.Key = "severity"
				if a.Value.Any() == slog.LevelWarn {
					a.Value = slog.StringValue("WARNING")
				}
			}
			return a
		},
	})))
}

func fatal(message string, err error) {
	slog.Error(message, "error", err)
	os.Exit(1)
}
