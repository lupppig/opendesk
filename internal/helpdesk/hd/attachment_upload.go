package hd

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/useopendesk/opendesk/internal/db"
	"github.com/useopendesk/opendesk/internal/domain"
	"github.com/useopendesk/opendesk/internal/httpx"
	"github.com/useopendesk/opendesk/internal/storage"
)

// MaxAttachmentUploadBody leaves room for the multipart envelope around the file.
const MaxAttachmentUploadBody = MaxAttachmentBytes + 1<<20

type attachmentUploadForm struct {
	File huma.FormFile `form:"file" required:"true" doc:"The file, at most 25 MB"`
}

type AttachmentUploadInput struct {
	RawBody huma.MultipartFormFiles[attachmentUploadForm]
}

type AttachmentUploadOutput struct {
	Body domain.Attachment
}

// LimitAttachmentUploadBody caps the request body before huma parses the form.
func LimitAttachmentUploadBody(api huma.API) func(huma.Context, func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		r, w := humachi.Unwrap(ctx)
		if r.ContentLength > MaxAttachmentUploadBody {
			_ = huma.WriteErr(api, ctx, http.StatusRequestEntityTooLarge, "Files can be at most 25 MB.")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, MaxAttachmentUploadBody)
		next(ctx)
	}
}

// Close removes temporary multipart files, including when authorization fails.
func (in *AttachmentUploadInput) Close() {
	if in.RawBody.Form != nil {
		_ = in.RawBody.Form.RemoveAll()
	}
}

func (in *AttachmentUploadInput) Save(ctx context.Context, st storage.Storage, q db.Querier, up Upload) (domain.Attachment, error) {
	data := in.RawBody.Data()
	if data == nil || data.File.File == nil || !data.File.IsSet {
		return domain.Attachment{}, httpx.Validation("file is required")
	}
	defer data.File.Close()
	up.Filename, up.Size, up.Body = data.File.Filename, data.File.Size, data.File.File
	return SaveUpload(ctx, st, q, up)
}
