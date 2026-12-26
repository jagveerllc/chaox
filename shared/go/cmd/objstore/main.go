// Command objstore creates the bucket of Compose and of the chart's bundled MinIO.
//
//	objstore mb [--retry-for D] s3://BUCKET   creates it if it is missing, retrying for up to D
//	                                          (for example 5m) while the store starts
//	objstore version
//
// It reads S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and
// S3_FORCE_PATH_STYLE. Without static keys it uses the AWS credential chain.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/chaox/shared/objstore"
)

// version is set with -ldflags "-X main.version=...".
var version = "dev"

const usage = "usage: objstore mb [--retry-for D] s3://BUCKET | version"

const (
	exitOK    = 0
	exitError = 1
	exitUsage = 2
)

// bucketMaker is the part of objstore.Client this needs.
type bucketMaker interface {
	MakeBucket(ctx context.Context, u objstore.URI) (created bool, err error)
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	cfg, err := objstore.ConfigFromEnv()
	if err != nil {
		fmt.Fprintf(os.Stderr, "objstore: %v\n", err)
		os.Exit(exitError)
	}
	os.Exit(run(ctx, os.Args[1:], objstore.New(cfg), 3*time.Second, os.Stdout, os.Stderr))
}

// run tries again after delay while --retry-for lasts, so an init container needs no shell loop.
func run(ctx context.Context, args []string, store bucketMaker, delay time.Duration, stdout, stderr io.Writer) int {
	if len(args) == 1 && args[0] == "version" {
		fmt.Fprintln(stdout, version)
		return exitOK
	}
	flags := flag.NewFlagSet("mb", flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.Usage = func() { fmt.Fprintln(stderr, usage) }
	retryFor := flags.Duration("retry-for", 0, "")
	if len(args) == 0 || args[0] != "mb" {
		flags.Usage()
		return exitUsage
	}
	if flags.Parse(args[1:]) != nil {
		return exitUsage
	}
	if flags.NArg() != 1 {
		flags.Usage()
		return exitUsage
	}
	u, err := objstore.Parse(flags.Arg(0))
	if err != nil {
		fmt.Fprintf(stderr, "objstore: %v\n", err)
		return exitError
	}

	deadline := time.Now().Add(*retryFor)
	for {
		created, err := store.MakeBucket(ctx, u)
		if err == nil {
			outcome := "already exists"
			if created {
				outcome = "created"
			}
			fmt.Fprintf(stdout, "bucket %s: %s\n", u.Bucket, outcome)
			return exitOK
		}
		if time.Now().Add(delay).After(deadline) {
			fmt.Fprintf(stderr, "objstore: %v\n", err)
			return exitError
		}
		fmt.Fprintf(stderr, "objstore: %v; retrying in %s\n", err, delay)
		select {
		case <-ctx.Done():
			return exitError
		case <-time.After(delay):
		}
	}
}
