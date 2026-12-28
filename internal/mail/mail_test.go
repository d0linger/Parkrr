package mail

import (
	"context"
	"errors"
	"io"
	"net"
	"net/textproto"
	"strings"
	"testing"
	"time"
)

// Begin one delivery to a loopback relay. The test controls every server reply.
func startLocalDelivery(t *testing.T, mode string) (net.Conn, context.CancelFunc, <-chan error) {
	t.Helper()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	deadline := time.Now().Add(10 * time.Second)
	if err := listener.SetDeadline(deadline); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	s := New(Config{Host: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port,
		TLS: mode, From: "sender@example.test", Timeout: time.Minute})
	result := make(chan error, 1)
	go func() { result <- s.Send(ctx, []string{"recipient@example.test"}, "test", "body") }()
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.SetDeadline(deadline); err != nil {
		t.Fatal(err)
	}
	return conn, cancel, result
}

func TestSMTPStopsOnCancellation(t *testing.T) {
	for _, mode := range []string{"starttls", "tls"} {
		t.Run(mode, func(t *testing.T) {
			_, cancel, result := startLocalDelivery(t, mode)
			cancel() // relay withholds the greeting or the TLS handshake
			select {
			case err := <-result:
				if err == nil {
					t.Fatal("canceled delivery reported success")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("SMTP delivery continued after cancellation")
			}
		})
	}
}

// takeMessage plays the relay up to the end of the message, without answering it.
func takeMessage(t *testing.T, conn net.Conn) *textproto.Conn {
	t.Helper()
	relay := textproto.NewConn(conn)
	if err := relay.PrintfLine("220 localhost ESMTP"); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"EHLO ", "MAIL FROM:", "RCPT TO:", "DATA"} {
		line, err := relay.ReadLine()
		if err != nil || !strings.HasPrefix(line, command) {
			t.Fatalf("expected %q, read %q (%v)", command, line, err)
		}
		response := "250 OK"
		if command == "DATA" {
			response = "354 Start mail input"
		}
		if err := relay.PrintfLine("%s", response); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := io.Copy(io.Discard, relay.DotReader()); err != nil {
		t.Fatal(err)
	}
	return relay
}

// Without an answer to the finished message nobody knows whether it was accepted. A refusal
// is an answer.
func TestSMTPTellsUnclearDeliveryFromRefusal(t *testing.T) {
	for _, c := range []struct {
		answer  string
		unclear bool
	}{{"", true}, {"451 try again later", false}, {"554 rejected", false}} {
		conn, _, result := startLocalDelivery(t, "none")
		relay := takeMessage(t, conn)
		if c.answer != "" {
			if err := relay.PrintfLine("%s", c.answer); err != nil {
				t.Fatal(err)
			}
		}
		_ = relay.Close()
		if err := <-result; err == nil || errors.Is(err, ErrUncertain) != c.unclear {
			t.Errorf("answer %q: %v, want unclear=%v", c.answer, err, c.unclear)
		}
	}
}

func TestSMTPAcceptedMessageSurvivesRelayDisconnect(t *testing.T) {
	conn, _, result := startLocalDelivery(t, "none")
	relay := takeMessage(t, conn)
	if err := relay.PrintfLine("250 accepted"); err != nil {
		t.Fatal(err)
	}
	// Withhold the QUIT reply after acknowledging delivery.
	if line, err := relay.ReadLine(); err != nil || line != "QUIT" {
		t.Fatalf("expected QUIT, read %q (%v)", line, err)
	}
	_ = relay.Close()
	if err := <-result; err != nil {
		t.Fatalf("accepted mail would be retried: %v", err)
	}
}

func TestDisabledSender(t *testing.T) {
	s := New(Config{}) // no host
	if s.Enabled() {
		t.Error("sender with empty host must be disabled")
	}
	if err := s.Send(context.Background(), []string{"a@b.c"}, "hi", "body"); err != ErrDisabled {
		t.Errorf("Send on disabled sender = %v, want ErrDisabled", err)
	}
}

func TestNewDefaults(t *testing.T) {
	s := New(Config{Host: "smtp.example.com"})
	if !s.Enabled() {
		t.Fatal("configured sender must be enabled")
	}
	ss, ok := s.(*smtpSender)
	if !ok {
		t.Fatalf("want *smtpSender, got %T", s)
	}
	if ss.cfg.Port != 587 || ss.cfg.TLS != "starttls" {
		t.Errorf("defaults not applied: port=%d tls=%q", ss.cfg.Port, ss.cfg.TLS)
	}
}

// cleanAddrs validates recipients via net/mail.ParseAddress: CRLF-injection and
// malformed values are dropped, display names are normalised to the bare address.
func TestCleanAddrsRejectsInjection(t *testing.T) {
	got := cleanAddrs([]string{
		"a@b.c",
		"  bob@x.io  ",
		"evil@x.io\r\nBcc: victim@x.io",
		"not-an-email",
		"Parkrr Büro <billing@park.rr>",
		"",
	})
	want := []string{"a@b.c", "bob@x.io", "billing@park.rr"}
	if len(got) != len(want) {
		t.Fatalf("cleanAddrs = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("cleanAddrs[%d] = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestAddrOnly(t *testing.T) {
	cases := map[string]string{
		"a@b.c":                    "a@b.c",
		"  a@b.c  ":                "a@b.c",
		"Parkrr <billing@park.rr>": "billing@park.rr",
		"<x@y.z>":                  "x@y.z",
	}
	for in, want := range cases {
		if got := addrOnly(in); got != want {
			t.Errorf("addrOnly(%q) = %q, want %q", in, got, want)
		}
	}
}

// A CR/LF in any header field must be stripped so it cannot inject a new header
// line (SMTP header injection). The body may keep its own newlines.
func TestBuildMessageHeaderInjection(t *testing.T) {
	msg := string(buildMessage(
		"billing@park.rr", "Parkrr\r\nBcc: a@evil",
		[]string{"kunde@example.com\r\nBcc: b@evil"},
		"Erinnerung\r\nBcc: c@evil",
		"Zeile 1\nZeile 2"))
	for _, bad := range []string{"\r\nBcc:", "\nBcc:", "\r\nbcc:"} {
		if strings.Contains(msg, bad) {
			t.Errorf("CRLF header injection survived (%q)\n---\n%s", bad, msg)
		}
	}
	if !strings.Contains(msg, "\r\n\r\nZeile 1\r\nZeile 2") {
		t.Error("body/separator not preserved")
	}
}

func TestBuildMessageHeaders(t *testing.T) {
	msg := string(buildMessage("billing@park.rr", "Parkrr Büro", []string{"kunde@example.com"},
		"Zahlungserinnerung – Rechnung 2026-0001", "Zeile 1\nZeile 2"))

	for _, want := range []string{
		"From: ", "billing@park.rr",
		"To: kunde@example.com",
		"Subject: ", // RFC2047-encoded, so don't match the raw umlaut text
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("message missing %q\n---\n%s", want, msg)
		}
	}
	// Body must be CRLF-normalised.
	if !strings.Contains(msg, "Zeile 1\r\nZeile 2") {
		t.Error("body not CRLF-normalised")
	}
	// Header/body separator present.
	if !strings.Contains(msg, "\r\n\r\n") {
		t.Error("missing header/body separator")
	}
}
