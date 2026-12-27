package handlers

import (
	"bytes"
	"compress/zlib"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf16"
)

type pdfText struct {
	y    float64 // millimeters from the top
	text string
}

var (
	pdfStream = regexp.MustCompile(`(?s)stream\n(.*?)\nendstream`)
	pdfDraw   = regexp.MustCompile(`(?s)BT [\d.]+ ([\d.]+) Td \((.*?)\) ?Tj ET`)
	pdfEscape = strings.NewReplacer(`\\`, `\`, `\(`, `(`, `\)`, `)`, `\r`, "\r")
)

// pdfPages lists the texts of every page of a generated document and where they stand.
func pdfPages(t *testing.T, doc []byte) [][]pdfText {
	t.Helper()
	var pages [][]pdfText
	for _, m := range pdfStream.FindAllSubmatch(doc, -1) {
		zr, err := zlib.NewReader(bytes.NewReader(m[1]))
		if err != nil {
			continue
		}
		content, _ := io.ReadAll(zr)
		var page []pdfText
		for _, d := range pdfDraw.FindAllSubmatch(content, -1) {
			y, _ := strconv.ParseFloat(string(d[1]), 64)
			raw := pdfEscape.Replace(string(d[2]))
			units := make([]uint16, len(raw)/2)
			for i := range units {
				units[i] = uint16(raw[2*i])<<8 | uint16(raw[2*i+1])
			}
			page = append(page, pdfText{297 - y/72*25.4, string(utf16.Decode(units))})
		}
		if len(page) > 0 {
			pages = append(pages, page)
		}
	}
	if len(pages) == 0 {
		t.Fatal("no text found in the document")
	}
	return pages
}

// The footer note stands on every page, below everything else, however long the invoice is.
func TestInvoiceFooterStandsBelowTheText(t *testing.T) {
	for _, footer := range []string{"Fußzeile", strings.TrimSpace(strings.Repeat("Fußzeile mit viel Text. ", 40)), "Fußzeile\nFußzeile 🚗", strings.TrimSpace(strings.Repeat("Fußzeile\n", 45))} {
		for items := 18; items <= 40; items++ { // around the end of the first page
			iv := invoice{Number: "FOOT", Total: 100, OpenAmount: 100, Note: "Hinweis",
				Seller: map[string]any{"name": "Demo", "iban": "AT611904300234573201", "uid": "ATU1", "footer": footer}}
			for i := range items {
				iv.Items = append(iv.Items, invoiceItem{Pos: i + 1, Description: "Miete 🚗", Quantity: 1})
			}
			data, err := invoicePDFBytes(iv)
			if err != nil {
				t.Fatal(err)
			}
			for n, page := range pdfPages(t, data) {
				text, foot, last := 0.0, 297.0, 0.0
				for _, d := range page {
					if strings.Contains(d.text, "Fußzeile") {
						foot, last = min(foot, d.y), max(last, d.y)
					} else if !strings.Contains(d.text, "viel Text") {
						text = max(text, d.y)
					}
				}
				if foot == 297 || text >= foot-3 || last > 292 {
					t.Fatalf("%d items, page %d: text down to %.1f mm, footer from %.1f to %.1f mm", items, n+1, text, foot, last)
				}
			}
		}
	}
}

func TestOutstandingReportRepeatsItsHeading(t *testing.T) {
	h := testHandler(t)
	mustExec(t, h, `WITH p AS (INSERT INTO persons (first_name, last_name, email, phone, address)
		SELECT 'Pay', 'Integration', '', '', '' FROM generate_series(1, 60) RETURNING id)
		INSERT INTO charges (person_id, description, amount, quantity, charged_on) SELECT id, 'offen', 5, 1, '2026-01-01' FROM p`)
	rec := callJSON(h, h.OutstandingReportPDF, http.MethodGet, "/api/reports/outstanding.pdf", "", nil)
	pages := pdfPages(t, rec.Body.Bytes())
	if len(pages) < 2 {
		t.Fatalf("%d pages, want at least 2", len(pages))
	}
	for i, page := range pages {
		if !slices.ContainsFunc(page, func(d pdfText) bool { return d.text == "Offen" }) {
			t.Errorf("page %d has no heading: %v", i+1, page[:min(6, len(page))])
		}
	}
}
