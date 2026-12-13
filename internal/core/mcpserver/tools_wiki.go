package mcpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/useopendesk/opendesk/internal/auth"
	"github.com/useopendesk/opendesk/internal/helpdesk/wikiconv"
	"github.com/useopendesk/opendesk/internal/helpdesk/wikiport"
)

// --- wiki ----------------------------------------------------------------------------

// The team's internal pages (contracts/wiki.md): runbooks, policies, how-tos, and the
// workspace's own pages, databases and canvases in Pages (contracts/pages.md). Never for
// customers; an AI client reads them as the member or key it acts for.

func wikiTools() []*tool {
	return []*tool{
		{
			Name: "search_wiki", Title: "Search the wiki", Scopes: []string{auth.ScopeWikiRead}, ReadOnly: true, Idempotent: true,
			Description: "Search the team's internal wiki (runbooks, policies, escalation steps, how-tos) and Pages (the workspace's own docs, notes and databases) by text. " +
				"Returns the best matching pages with where they sit, which of the two they are in and a passage around the match; read one with get_wiki_page.",
			Schema: obj(map[string]any{
				"query": strN("What to search for.", 1, 200),
				"limit": integer("How many pages to return.", 1, 20, 8),
				"area":  enum("Only the wiki's pages or only Pages'; left out, both.", "wiki", "pages"),
			}, "query"),
			Run: searchWiki,
		},
		{
			Name: "get_wiki_page", Title: "Read a wiki page", Scopes: []string{auth.ScopeWikiRead}, ReadOnly: true, Idempotent: true,
			Description: "Read one page of the team's internal wiki: its text in Markdown (the form update_wiki_page takes) or, with format html, its blocks as the editor stores them, its icon, where it sits, its subpages, who changed it last and its version. " +
				"Markdown cannot hold every block (colours, columns, table of contents, synced blocks, mentions, dates, buttons are lost): read and write a page that has them as html.",
			Schema: obj(map[string]any{
				"page":   str("The page id."),
				"format": enum("Markdown (default) or html: every block the editor has (colours, columns, toggles, table of contents, synced blocks, mentions, dates and more), as the editor stores them.", "markdown", "html"),
			}, "page"),
			Run: getWikiPage,
		},
		{
			Name: "create_wiki_page", Title: "Create a wiki page", Scopes: []string{auth.ScopeWikiWrite},
			Description: "Add a page to the team's internal wiki or to Pages, at the top level or under another page (where it goes in that page's), optionally with an emoji icon. Markdown body, or html with format html for blocks Markdown cannot hold.",
			Schema: obj(map[string]any{
				"title":  strN("The page title.", 1, 200),
				"icon":   str("One emoji shown beside the title (optional)."),
				"body":   strN("The page, in markdown or, with format html, in the editor's html.", 0, 50000),
				"format": enum("Markdown (default) or html: every block the editor has (colours, columns, toggles, table of contents, synced blocks, mentions, dates and more), as the editor stores them.", "markdown", "html"),
				"parent": str("Put it under this page (an id; optional)."),
				"area":   enum("At the top level, the wiki (default) or Pages.", "wiki", "pages"),
			}, "title"),
			Run: createWikiPage,
		},
		{
			Name: "update_wiki_page", Title: "Update a wiki page", Scopes: []string{auth.ScopeWikiWrite}, Destructive: true,
			Description: "Rename a wiki page, set or clear its icon, or replace its text. Pass the version get_wiki_page returned: when a teammate changed the page since, " +
				"the update is refused (page_changed) instead of overwriting their work. Markdown body, or html with format html (what get_wiki_page returned with format html, edited).",
			Schema: obj(map[string]any{
				"page":    str("The page id."),
				"title":   strN("A new title.", 1, 200),
				"icon":    str("A new icon, one emoji; an empty string removes it. Left out, the icon stays."),
				"body":    strN("The whole new text, in markdown or, with format html, in the editor's html. It replaces the page's text.", 0, 50000),
				"format":  enum("Markdown (default) or html: every block the editor has (colours, columns, toggles, table of contents, synced blocks, mentions, dates and more), as the editor stores them.", "markdown", "html"),
				"version": map[string]any{"type": "integer", "description": "The version this change is based on, from get_wiki_page.", "minimum": 1},
			}, "page"),
			Run: updateWikiPage,
		},
	}
}

// pageChars is the most text get_wiki_page returns.
const pageChars = 20000

// fileSignature is the signature of a file link the API hands a reader; the page's text names its
// files by their plain path instead.
var fileSignature = regexp.MustCompile(`\?exp=\d+(?:&|&amp;)sig=[0-9a-fA-F]+`)

type apiWikiRef struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Icon  string `json:"icon"`
}

type apiWikiPage struct {
	ID          string       `json:"id"`
	Title       string       `json:"title"`
	Icon        string       `json:"icon"`
	Area        string       `json:"area"`
	BodyHTML    string       `json:"body_html"`
	Version     int          `json:"version"`
	UpdatedAt   time.Time    `json:"updated_at"`
	Breadcrumbs []apiWikiRef `json:"breadcrumbs"`
	Children    []apiWikiRef `json:"children"`
	UpdatedBy   *struct {
		Name string `json:"name"`
	} `json:"updated_by"`
}

type outWikiRef struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type outWikiPage struct {
	ID        string       `json:"id"`
	Title     string       `json:"title"`
	Icon      string       `json:"icon,omitempty"`
	Area      string       `json:"area,omitempty"`
	Path      string       `json:"path,omitempty"`
	Text      string       `json:"text,omitempty"`
	HTML      string       `json:"html,omitempty"`
	Subpages  []outWikiRef `json:"subpages,omitempty"`
	Version   int          `json:"version"`
	UpdatedBy string       `json:"updated_by,omitempty"`
	UpdatedAt time.Time    `json:"updated_at"`
}

func untitled(s string) string {
	if strings.TrimSpace(s) == "" {
		return "Untitled"
	}
	return s
}

func wikiPath(refs []apiWikiRef) string {
	parts := make([]string, len(refs))
	for i, r := range refs {
		parts[i] = untitled(r.Title)
	}
	return strings.Join(parts, " / ")
}

func compactWikiPage(p apiWikiPage, text, html bool) outWikiPage {
	o := outWikiPage{ID: p.ID, Title: untitled(p.Title), Icon: p.Icon, Area: p.Area, Path: wikiPath(p.Breadcrumbs), Version: p.Version, UpdatedAt: p.UpdatedAt}
	if html {
		o.HTML = fileSignature.ReplaceAllString(p.BodyHTML, "")
	}
	if text {
		o.Text = clip(fileSignature.ReplaceAllString(wikiconv.Markdown(p.BodyHTML, wikiconv.MarkdownOptions{PagePaths: true}), ""), pageChars)
		for _, c := range p.Children {
			o.Subpages = append(o.Subpages, outWikiRef{ID: c.ID, Title: untitled(c.Title)})
		}
	}
	if p.UpdatedBy != nil {
		o.UpdatedBy = p.UpdatedBy.Name
	}
	return o
}

func searchWiki(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Query string `json:"query"`
		Limit int    `json:"limit"`
		Area  string `json:"area"`
	}](raw)
	if err != nil {
		return nil, err
	}
	query := strings.TrimSpace(a.Query)
	if query == "" {
		return nil, invalid("query is empty")
	}
	limit := a.Limit
	if limit <= 0 {
		limit = 8
	}
	var pg page[struct {
		ID        string       `json:"id"`
		Title     string       `json:"title"`
		Snippet   string       `json:"snippet"`
		Path      []apiWikiRef `json:"path"`
		UpdatedAt time.Time    `json:"updated_at"`
		Area      string       `json:"area"`
	}]
	params := url.Values{"q": {clip(query, 200)}, "limit": {strconv.Itoa(min(limit, 20))}}
	if a.Area == "wiki" || a.Area == "pages" {
		params.Set("area", a.Area)
	}
	if err := c.get(ctx, "/v1/wiki/search", params, &pg); err != nil {
		return nil, err
	}
	type hit struct {
		ID        string    `json:"id"`
		Title     string    `json:"title"`
		Area      string    `json:"area"`
		Path      string    `json:"path,omitempty"`
		Snippet   string    `json:"snippet,omitempty"`
		UpdatedAt time.Time `json:"updated_at"`
	}
	out := struct {
		Pages []hit `json:"pages"`
	}{Pages: []hit{}}
	for _, h := range pg.Data {
		out.Pages = append(out.Pages, hit{ID: h.ID, Title: untitled(h.Title), Area: h.Area, Path: wikiPath(h.Path), Snippet: clip(h.Snippet, 400), UpdatedAt: h.UpdatedAt})
	}
	return out, nil
}

func wikiHTML(format string) (bool, error) {
	switch format {
	case "", "markdown":
		return false, nil
	case "html":
		return true, nil
	}
	return false, invalid("format must be markdown or html")
}

func getWikiPage(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Page   string `json:"page"`
		Format string `json:"format"`
	}](raw)
	if err != nil {
		return nil, err
	}
	asHTML, err := wikiHTML(a.Format)
	if err != nil {
		return nil, err
	}
	id, err := idRef(a.Page, "page")
	if err != nil {
		return nil, err
	}
	var p apiWikiPage
	if err := c.get(ctx, "/v1/wiki/pages/"+id, nil, &p); err != nil {
		return nil, err
	}
	return compactWikiPage(p, !asHTML, asHTML), nil
}

// wikiText checks a body and turns it into page HTML: Markdown through the importer's
// parser, or html as it is (the wiki sanitizes every body it saves).
func wikiText(body string, asHTML bool) (string, error) {
	if utf8.RuneCountInString(body) > 50000 {
		return "", invalid("body must be at most 50,000 characters")
	}
	if strings.TrimSpace(body) == "" {
		return "", nil
	}
	if asHTML {
		return body, nil
	}
	return wikiport.PageBody(body), nil
}

func wikiTitle(raw string) (string, error) {
	title := strings.Join(strings.Fields(raw), " ")
	if title == "" || utf8.RuneCountInString(title) > 200 {
		return "", invalid("title must be 1 to 200 characters")
	}
	return title, nil
}

func createWikiPage(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Title  string `json:"title"`
		Icon   string `json:"icon"`
		Body   string `json:"body"`
		Parent string `json:"parent"`
		Area   string `json:"area"`
		Format string `json:"format"`
	}](raw)
	if err != nil {
		return nil, err
	}
	asHTML, err := wikiHTML(a.Format)
	if err != nil {
		return nil, err
	}
	title, err := wikiTitle(a.Title)
	if err != nil {
		return nil, err
	}
	html, err := wikiText(a.Body, asHTML)
	if err != nil {
		return nil, err
	}
	// The API checks the icon: one emoji, or empty.
	req := map[string]any{"title": title, "icon": a.Icon, "body_html": html}
	if a.Area == "pages" {
		req["area"] = "pages"
	}
	if strings.TrimSpace(a.Parent) != "" {
		if req["parent_id"], err = idRef(a.Parent, "parent"); err != nil {
			return nil, err
		}
	}
	var p apiWikiPage
	if err := c.do(ctx, http.MethodPost, "/v1/wiki/pages", nil, req, &p); err != nil {
		return nil, err
	}
	return compactWikiPage(p, false, false), nil
}

func updateWikiPage(ctx context.Context, c *caller, raw json.RawMessage) (any, error) {
	a, err := decode[struct {
		Page    string  `json:"page"`
		Title   *string `json:"title"`
		Icon    *string `json:"icon"`
		Body    *string `json:"body"`
		Format  string  `json:"format"`
		Version int     `json:"version"`
	}](raw)
	if err != nil {
		return nil, err
	}
	asHTML, err := wikiHTML(a.Format)
	if err != nil {
		return nil, err
	}
	id, err := idRef(a.Page, "page")
	if err != nil {
		return nil, err
	}
	req := map[string]any{}
	if a.Title != nil {
		if req["title"], err = wikiTitle(*a.Title); err != nil {
			return nil, err
		}
	}
	if a.Icon != nil {
		req["icon"] = *a.Icon
	}
	if a.Body != nil {
		body, err := wikiText(*a.Body, asHTML)
		if err != nil {
			return nil, err
		}
		if !asHTML {
			var current apiWikiPage
			if err := c.get(ctx, "/v1/wiki/pages/"+id, nil, &current); err != nil {
				return nil, err
			}
			body = wikiport.KeepBlockIDs(body, current.BodyHTML)
		}
		req["body_html"] = body
	}
	if len(req) == 0 {
		return nil, invalid("give a title, an icon or a body")
	}
	if a.Version > 0 {
		req["version"] = a.Version
	}
	var p apiWikiPage
	if err := c.do(ctx, http.MethodPatch, "/v1/wiki/pages/"+id, nil, req, &p); err != nil {
		return nil, err
	}
	return compactWikiPage(p, false, false), nil
}
