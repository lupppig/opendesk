// Package doctext reads the text layer of PDF and DOCX files, within page, size and time
// limits, for the knowledge base and the MCP server's attachment reads.
package doctext

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/ledongthuc/pdf"
)

const (
	extractTimeout = 2 * time.Minute
	maxDocxXML     = 64 << 20
	maxPDFPages    = 2000
)

// ErrUnreadable is a file the parser cannot read, a parser that panicked or one that ran
// past the time limit.
var ErrUnreadable = errors.New("unreadable file")

// PDF returns the text layer of a PDF's pages, empty for a scan without one.
func PDF(ctx context.Context, data []byte) (string, error) {
	return withTimeout(ctx, func() (string, error) { return pdfText(data) })
}

// DOCX returns the text of a Word document.
func DOCX(ctx context.Context, data []byte) (string, error) {
	return withTimeout(ctx, func() (string, error) { return docxText(data) })
}

// withTimeout runs a parser that cannot be canceled, giving up after extractTimeout. A
// parser panic on a malformed file becomes ErrUnreadable.
func withTimeout(ctx context.Context, fn func() (string, error)) (string, error) {
	type result struct {
		s   string
		err error
	}
	ch := make(chan result, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				ch <- result{"", ErrUnreadable}
			}
		}()
		s, err := fn()
		ch <- result{s, err}
	}()
	ctx, cancel := context.WithTimeout(ctx, extractTimeout)
	defer cancel()
	select {
	case r := <-ch:
		return r.s, r.err
	case <-ctx.Done():
		return "", ErrUnreadable
	}
}

// --- PDF ------------------------------------------------------------------------------

// pdfText reads the text layer of every page. Text objects become lines, line moves
// new lines, and wide glyph gaps (TJ adjustments) spaces; pages are paragraphs.
func pdfText(data []byte) (string, error) {
	r, err := pdf.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", ErrUnreadable
	}
	n := min(r.NumPage(), maxPDFPages)
	var out strings.Builder
	for i := 1; i <= n; i++ {
		t := pdfPageText(r.Page(i))
		if t = Tidy(t); t != "" {
			out.WriteString(t)
			out.WriteString("\n\n")
		}
	}
	return out.String(), nil
}

func pdfPageText(p pdf.Page) (text string) {
	defer func() {
		if recover() != nil {
			text = ""
		}
	}()
	if p.V.IsNull() || p.V.Key("Contents").Kind() == pdf.Null {
		return ""
	}
	var b strings.Builder
	fonts := map[string]pdf.TextEncoding{}
	var enc pdf.TextEncoding
	newline := func() {
		if b.Len() > 0 && !strings.HasSuffix(b.String(), "\n") {
			b.WriteByte('\n')
		}
	}
	space := func() {
		if s := b.String(); len(s) > 0 && !strings.HasSuffix(s, " ") && !strings.HasSuffix(s, "\n") {
			b.WriteByte(' ')
		}
	}
	show := func(raw string) {
		if enc == nil {
			b.WriteString(pdfFallbackDecode(raw))
			return
		}
		b.WriteString(enc.Decode(raw))
	}
	var lastY float64
	haveY := false
	pdf.Interpret(p.V.Key("Contents"), func(stk *pdf.Stack, op string) {
		args := make([]pdf.Value, stk.Len())
		for i := len(args) - 1; i >= 0; i-- {
			args[i] = stk.Pop()
		}
		switch op {
		case "BT":
			haveY = false
		case "ET":
			newline()
		case "Tf":
			if len(args) == 2 {
				name := args[0].Name()
				e, ok := fonts[name]
				if !ok {
					f := p.Font(name)
					e = f.Encoder()
					fonts[name] = e
				}
				enc = e
			}
		case "Td", "TD":
			if len(args) == 2 {
				if args[1].Float64() != 0 {
					newline()
				} else if args[0].Float64() > 0 {
					space()
				}
			}
		case "Tm":
			if len(args) == 6 {
				y := args[5].Float64()
				if haveY && y != lastY {
					newline()
				} else if haveY {
					space()
				}
				lastY, haveY = y, true
			}
		case "T*":
			newline()
		case "'", "\"":
			newline()
			if len(args) > 0 {
				show(args[len(args)-1].RawString())
			}
		case "Tj":
			if len(args) == 1 {
				show(args[0].RawString())
			}
		case "TJ":
			if len(args) == 1 {
				v := args[0]
				for i := 0; i < v.Len(); i++ {
					x := v.Index(i)
					switch x.Kind() {
					case pdf.String:
						show(x.RawString())
					case pdf.Integer, pdf.Real:
						// A gap wider than a quarter of the font size separates words.
						if x.Float64() < -250 {
							space()
						}
					}
				}
			}
		}
	})
	return b.String()
}

// pdfFallbackDecode reads text shown before any font is set as Latin-1.
func pdfFallbackDecode(raw string) string {
	r := make([]rune, 0, len(raw))
	for i := 0; i < len(raw); i++ {
		r = append(r, rune(raw[i]))
	}
	return string(r)
}

// --- DOCX -----------------------------------------------------------------------------

// docxText reads word/document.xml: paragraphs as paragraphs, table rows as lines of
// cells separated by " | ".
func docxText(data []byte) (string, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", ErrUnreadable
	}
	var doc *zip.File
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			doc = f
			break
		}
	}
	if doc == nil {
		return "", ErrUnreadable
	}
	rc, err := doc.Open()
	if err != nil {
		return "", ErrUnreadable
	}
	defer rc.Close()
	dec := xml.NewDecoder(io.LimitReader(rc, maxDocxXML))
	var out, para strings.Builder
	var cells []string
	tableDepth, inText := 0, false
	endPara := func() {
		t := strings.TrimSpace(para.String())
		para.Reset()
		if tableDepth > 0 {
			if t != "" {
				if n := len(cells); n > 0 && cells[n-1] != "" {
					cells[n-1] += " " + t
				} else if n > 0 {
					cells[n-1] = t
				}
			}
			return
		}
		if t != "" {
			out.WriteString(t)
			out.WriteString("\n\n")
		}
	}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", ErrUnreadable
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "t":
				inText = true
			case "tab":
				para.WriteByte('\t')
			case "br", "cr":
				para.WriteByte('\n')
			case "tbl":
				tableDepth++
			case "tr":
				if tableDepth == 1 {
					cells = cells[:0]
				}
			case "tc":
				if tableDepth == 1 {
					cells = append(cells, "")
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				endPara()
			case "tr":
				if tableDepth == 1 {
					row := strings.TrimSpace(strings.Join(cells, " | "))
					if strings.Trim(row, "| ") != "" {
						out.WriteString(row)
						out.WriteByte('\n')
					}
				}
			case "tbl":
				tableDepth--
				if tableDepth == 0 {
					out.WriteByte('\n')
				}
			}
		case xml.CharData:
			if inText {
				para.Write(t)
			}
		}
	}
	return Tidy(out.String()), nil
}

var manyBreaks = regexp.MustCompile(`\n{3,}`)

// Tidy trims trailing space from every line and keeps at most one empty line in a row.
func Tidy(s string) string {
	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	for i, l := range lines {
		lines[i] = strings.TrimRightFunc(l, unicode.IsSpace)
	}
	return strings.TrimSpace(manyBreaks.ReplaceAllString(strings.Join(lines, "\n"), "\n\n"))
}
