// SPDX-License-Identifier: Apache-2.0
package main

// Under any other name this program is the phone's command of that name
// (apple-calendar, minis-open, ...): it hands its arguments and input to the
// phone and gives back output, errors and exit code. Input is taken from
// a pipe or a file only, and read to its end.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

func phoneCommand(name string) int {
	say := func(code int, format string, a ...any) int {
		fmt.Fprintf(os.Stderr, name+": "+format+"\n", a...)
		return code
	}
	api, token := os.Getenv("MINIS_PHONE_API"), os.Getenv("MINIS_PHONE_TOKEN")
	if api == "" || token == "" {
		return say(126, "only commands Minis runs may use the phone")
	}
	var in []byte
	if st, err := os.Stdin.Stat(); err == nil && (st.Mode()&os.ModeNamedPipe != 0 || st.Mode().IsRegular()) {
		if in, err = io.ReadAll(os.Stdin); err != nil {
			return say(1, "%v", err)
		}
	}
	cwd, _ := os.Getwd()
	body, _ := json.Marshal(map[string]any{"args": os.Args[1:], "cwd": cwd, "stdinBase64": base64.StdEncoding.EncodeToString(in)})
	req, err := http.NewRequest("POST", api+"/v1/commands/"+url.PathEscape(name), bytes.NewReader(body))
	if err != nil {
		return say(125, "%v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	r, err := (&http.Client{Transport: &http.Transport{}}).Do(req)
	if err != nil {
		return say(125, "the phone cannot be reached: %v", err)
	}
	defer r.Body.Close()
	var a struct {
		Exit                            int
		Stdout, Stderr, Encoding, Error string
	}
	if err := json.NewDecoder(r.Body).Decode(&a); err != nil {
		return say(125, "%s: %v", r.Status, err)
	}
	if r.StatusCode != http.StatusOK {
		return say(125, "%s", a.Error)
	}
	for _, p := range []struct {
		f *os.File
		s string
	}{{os.Stdout, a.Stdout}, {os.Stderr, a.Stderr}} {
		b := []byte(p.s)
		if a.Encoding == "base64" {
			b, _ = base64.StdEncoding.DecodeString(p.s)
		}
		_, _ = p.f.Write(b)
	}
	return a.Exit
}
