package wikiport

import (
	"regexp"
	"strings"

	"golang.org/x/net/html"
)

const uuidPattern = `[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`

var (
	pageFile = regexp.MustCompile(`/v1/attachments/([0-9a-fA-F-]{36})`)
	pagePath = regexp.MustCompile(`^/wiki/(` + uuidPattern + `)(?:#(` + uuidPattern + `))?$`)

	// idBlocks are the blocks whose text a block id is matched by.
	idBlocks = map[string]bool{"p": true, "h1": true, "h2": true, "h3": true, "li": true, "blockquote": true, "pre": true}
)

// PageBody is the page body, as the wiki stores it, of Markdown that a person or an AI client
// wrote or read back through wikiconv.Markdown: the importer's parser and normalizer, so
// headings, tables, rules, line breaks, task lists and callouts keep their shape. A file a
// page names by its plain path (/v1/attachments/<id>) stays; saving the page checks whose it is.
// A link written as /wiki/<id> (with #<block id> for a block) is a link to that page.
func PageBody(markdown string) string {
	imp := &importer{
		fs:        newFiles(),
		res:       &Result{refs: map[string]bool{}},
		blocks:    map[string]string{},
		pageLinks: true,
	}
	for _, m := range pageFile.FindAllStringSubmatch(markdown, -1) {
		imp.res.refs[refIn(m[1])] = true
	}
	root := parseFragment(markdownToHTML(markdown, mdOptions{breaks: true}))
	d := &doc{imp: imp}
	d.normalize(root)
	return sanitize(renderChildren(root))
}

type idBlock struct {
	tag, text, id string
}

// KeepBlockIDs gives the blocks of body, a page written back as Markdown, the block ids they
// had in old, the page as stored: a link to a heading names its id, and Markdown carries none.
// A block is matched by its text first, then an edited one by the words it still shares; a new
// block gets no id.
func KeepBlockIDs(body, old string) string {
	var olds []idBlock
	walkBlocks(parseFragment(old), func(n *html.Node) {
		if id := getAttr(n, "data-block-id"); id != "" {
			olds = append(olds, idBlock{n.Data, blockText(n), id})
		}
	})
	if len(olds) == 0 {
		return body
	}
	root := parseFragment(body)
	var news []*html.Node
	walkBlocks(root, func(n *html.Node) {
		if getAttr(n, "data-block-id") == "" {
			news = append(news, n)
		}
	})
	taken := make([]bool, len(olds))
	done := make([]bool, len(news))
	give := func(i, j int) {
		setAttr(news[i], "data-block-id", olds[j].id)
		taken[j], done[i] = true, true
	}
	for i, n := range news {
		text := blockText(n)
		for j, o := range olds {
			if !taken[j] && o.tag == n.Data && o.text == text {
				give(i, j)
				break
			}
		}
	}
	for i, n := range news {
		if done[i] {
			continue
		}
		words := strings.Fields(blockText(n))
		for j, o := range olds {
			if !taken[j] && o.tag == n.Data && sharesWords(words, strings.Fields(o.text)) {
				give(i, j)
				break
			}
		}
	}
	return sanitize(renderChildren(root))
}

func walkBlocks(n *html.Node, visit func(*html.Node)) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type != html.ElementNode {
			continue
		}
		if idBlocks[c.Data] {
			visit(c)
		}
		walkBlocks(c, visit)
	}
}

func blockText(n *html.Node) string { return strings.Join(strings.Fields(textOf(n)), " ") }

func sharesWords(a, b []string) bool {
	if len(a) == 0 || len(b) == 0 {
		return false
	}
	in := map[string]bool{}
	for _, w := range b {
		in[strings.ToLower(strings.Trim(w, ".,;:!?()\"'"))] = true
	}
	same := 0
	seen := map[string]bool{}
	for _, w := range a {
		w = strings.ToLower(strings.Trim(w, ".,;:!?()\"'"))
		if in[w] && !seen[w] {
			same++
		}
		seen[w] = true
	}
	return 2*same >= max(len(seen), len(in))
}
