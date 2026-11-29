//go:build linux

package processsecurity

import (
	"errors"
	"io"
	"strings"
	"testing"
)

const validStatus = "Uid:\t1000\t1000\t1000\t1000\n" +
	"Gid:\t1001\t1001\t1001\t1001\n" +
	"Groups:\t1001\n" +
	"CapInh:\t0000000000000000\n" +
	"CapPrm:\t0000000000000000\n" +
	"CapEff:\t0000000000000000\n" +
	"CapBnd:\t000001ffffffffff\n" +
	"CapAmb:\t0000000000000000\n" +
	"NoNewPrivs:\t1\n"

func TestCheckStatusAcceptsFixedUnprivilegedCredentials(t *testing.T) {
	if err := CheckStatus(1000, 1001, strings.NewReader("Name:\tbroker\n"+validStatus)); err != nil {
		t.Fatal(err)
	}
}

func TestCheckStatusRejectsPrivilegeRegainAndMalformedSnapshots(t *testing.T) {
	tests := map[string]struct {
		uid, gid int
		status   io.Reader
	}{
		"root effective uid":        {0, 1001, strings.NewReader(validStatus)},
		"root effective gid":        {1000, 0, strings.NewReader(validStatus)},
		"nil status":                {1000, 1001, nil},
		"saved root uid":            {1000, 1001, strings.NewReader(strings.Replace(validStatus, "Uid:\t1000\t1000\t1000\t1000", "Uid:\t1000\t1000\t0\t1000", 1))},
		"saved root gid":            {1000, 1001, strings.NewReader(strings.Replace(validStatus, "Gid:\t1001\t1001\t1001\t1001", "Gid:\t1001\t1001\t0\t1001", 1))},
		"extra supplementary group": {1000, 1001, strings.NewReader(strings.Replace(validStatus, "Groups:\t1001", "Groups:\t1001 44", 1))},
		"malformed group":           {1000, 1001, strings.NewReader(strings.Replace(validStatus, "Groups:\t1001", "Groups:\tnot-a-gid", 1))},
		"missing groups":            {1000, 1001, strings.NewReader(strings.Replace(validStatus, "Groups:\t1001\n", "", 1))},
		"permitted raw io":          {1000, 1001, strings.NewReader(strings.Replace(validStatus, "CapPrm:\t0000000000000000", "CapPrm:\t0000000000020000", 1))},
		"unrelated effective cap":   {1000, 1001, strings.NewReader(strings.Replace(validStatus, "CapEff:\t0000000000000000", "CapEff:\t1", 1))},
		"inherited capability":      {1000, 1001, strings.NewReader(strings.Replace(validStatus, "CapInh:\t0000000000000000", "CapInh:\t1", 1))},
		"ambient capability":        {1000, 1001, strings.NewReader(strings.Replace(validStatus, "CapAmb:\t0000000000000000", "CapAmb:\t1", 1))},
		"new privileges permitted":  {1000, 1001, strings.NewReader(strings.Replace(validStatus, "NoNewPrivs:\t1", "NoNewPrivs:\t0", 1))},
		"duplicate uid":             {1000, 1001, strings.NewReader(validStatus + "Uid:\t1000\t1000\t1000\t1000\n")},
		"missing permitted":         {1000, 1001, strings.NewReader(strings.Replace(validStatus, "CapPrm:\t0000000000000000\n", "", 1))},
		"malformed uid":             {1000, 1001, strings.NewReader(strings.Replace(validStatus, "Uid:\t1000\t1000\t1000\t1000", "Uid:\t1000", 1))},
		"bad capability hex":        {1000, 1001, strings.NewReader(strings.Replace(validStatus, "CapEff:\t0000000000000000", "CapEff:\tbad!", 1))},
		"read error":                {1000, 1001, errorReader{}},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			if err := CheckStatus(test.uid, test.gid, test.status); !errors.Is(err, ErrExcessPrivilege) {
				t.Fatalf("CheckStatus error = %v, want ErrExcessPrivilege", err)
			}
		})
	}
}

type errorReader struct{}

func (errorReader) Read([]byte) (int, error) { return 0, errors.New("status unavailable") }
