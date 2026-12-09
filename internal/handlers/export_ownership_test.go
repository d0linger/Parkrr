package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func personArchive(t *testing.T, h *Handler, id int64) *zip.Reader {
	t.Helper()
	rec := callJSON(h, h.PersonDataExport, http.MethodGet, "/api/persons/x/export", strconv.FormatInt(id, 10), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("export: %d %s", rec.Code, rec.Body.String())
	}
	z, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	return z
}

func personArchiveFile(t *testing.T, z *zip.Reader, name string) string {
	t.Helper()
	content, err := fs.ReadFile(z, name)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func TestPersonMailExportAndErasureUseDeliveryOwner(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	a, b := createIntegrationPerson(t, h), createIntegrationPerson(t, h)
	t.Cleanup(func() {
		_ = purgeExec(context.Background(), h.Pool, `DELETE FROM persons WHERE id=ANY($1)`, []int64{a, b})
	})
	const shared = "shared@example.invalid"
	if _, err := h.Pool.Exec(ctx, `UPDATE persons SET email=$1 WHERE id=ANY($2)`, shared, []int64{a, b}); err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"offen", "abgelehnt"} {
		if _, err := h.Pool.Exec(ctx, `INSERT INTO portal_requests(person_id,kind,payload,status)
			VALUES ($1,'contact_update',jsonb_build_object('email','other@example.invalid'::text),$2)`, a, status); err != nil {
			t.Fatal(err)
		}
	}
	var ids []int64
	t.Cleanup(func() { _, _ = h.Pool.Exec(context.Background(), `DELETE FROM mail_log WHERE id=ANY($1)`, ids) })
	for _, row := range []struct {
		owner              *int64
		recipient, subject string
	}{
		{&a, shared, "mail-for-A"}, {&b, shared, "mail-for-B"},
		{&b, "other@example.invalid", "historical-B"}, {nil, "other@example.invalid, operator@example.invalid", "legacy-unowned"},
	} {
		var id int64
		if err := h.Pool.QueryRow(ctx, `INSERT INTO mail_log(person_id,recipients,subject,ok) VALUES($1,$2,$3,true) RETURNING id`,
			row.owner, row.recipient, row.subject).Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	archive := personArchiveFile(t, personArchive(t, h, a), "mail_protokoll.json")
	if !strings.Contains(archive, "mail-for-A") || strings.Contains(archive, "mail-for-B") ||
		strings.Contains(archive, "historical-B") || strings.Contains(archive, "legacy-unowned") {
		t.Fatalf("incorrect attribution: %s", archive)
	}
	if rec := anonymize(t, h, a); rec.Code != http.StatusOK {
		t.Fatalf("anonymize: %d %s", rec.Code, rec.Body.String())
	}
	for i, want := range []string{"anonymisiert", shared, "other@example.invalid", "other@example.invalid, operator@example.invalid"} {
		var got string
		if err := h.Pool.QueryRow(ctx, `SELECT recipients FROM mail_log WHERE id=$1`, ids[i]).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("delivery %d recipients %q, want %q", i, got, want)
		}
	}
}

func TestVehicleAuditExportFollowsEventOwner(t *testing.T) {
	h := testHandler(t)
	a, vehicle, category := seasonFixture(t, h, "")
	b := createIntegrationPerson(t, h)
	edit := func(owner int64, note string) {
		t.Helper()
		rec := callJSON(h, h.UpdateVehicle, http.MethodPut, "/api/vehicles/x", strconv.FormatInt(vehicle, 10),
			map[string]any{"person_id": owner, "category_id": category, "billing_period": "monthly", "status": "stored",
				"start_date": "2025-11-01", "label": note, "notes": note})
		if rec.Code != http.StatusOK {
			t.Fatalf("edit: %d %s", rec.Code, rec.Body.String())
		}
	}
	history := func(note string) string {
		t.Helper()
		if _, err := h.Pool.Exec(t.Context(), `INSERT INTO vehicle_status_history(vehicle_id,new_status,note)
			VALUES ($1,'stored',$2)`, vehicle, note); err != nil {
			t.Fatal(err)
		}
		var id int64
		if err := h.Pool.QueryRow(t.Context(), `INSERT INTO vehicle_photos(vehicle_id,filename,content_type,byte_size,data)
			VALUES ($1,$2,'image/png',$3,$4) RETURNING id`, vehicle, note, len(note), []byte(note)).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return "fotos/foto-" + strconv.FormatInt(id, 10) + ".png"
	}
	edit(a, "past-owner-private")
	oldPhoto := history("old-owner-history")
	edit(b, "new-owner-private")
	newPhoto := history("new-owner-history")
	edit(b, "later-owner-private")
	for _, tc := range []struct {
		owner             int64
		want, hide        []string
		note, otherNote   string
		photo, otherPhoto string
	}{
		{a, []string{"past-owner-private", "Halterwechsel"}, []string{"new-owner-private", "later-owner-private"},
			"old-owner-history", "new-owner-history", oldPhoto, newPhoto},
		{b, []string{"new-owner-private", "later-owner-private", "Halterwechsel"}, []string{"past-owner-private"},
			"new-owner-history", "old-owner-history", newPhoto, oldPhoto},
	} {
		z := personArchive(t, h, tc.owner)
		content := personArchiveFile(t, z, "aenderungsprotokoll.json")
		for _, v := range tc.want {
			if !strings.Contains(content, v) {
				t.Errorf("owner %d missing %q in %s", tc.owner, v, content)
			}
		}
		for _, v := range tc.hide {
			if strings.Contains(content, v) {
				t.Errorf("owner %d sees %q in %s", tc.owner, v, content)
			}
		}
		for _, name := range []string{"status_verlauf.json", "fotos.json"} {
			content := personArchiveFile(t, z, name)
			if !strings.Contains(content, tc.note) || strings.Contains(content, tc.otherNote) {
				t.Errorf("owner %d has wrong history in %s: %s", tc.owner, name, content)
			}
		}
		if got := personArchiveFile(t, z, tc.photo); got != tc.note {
			t.Errorf("owner %d photo content = %q", tc.owner, got)
		}
		if _, err := fs.Stat(z, tc.otherPhoto); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("owner %d has other customer's photo or unreadable archive: %v", tc.owner, err)
		}
		timeline := callJSON(h, h.PersonTimeline, http.MethodGet, "/api/persons/x/timeline", strconv.FormatInt(tc.owner, 10), nil)
		if timeline.Code != http.StatusOK || !strings.Contains(timeline.Body.String(), tc.note) ||
			strings.Contains(timeline.Body.String(), tc.otherNote) {
			t.Errorf("owner %d has wrong timeline: %s", tc.owner, timeline.Body.String())
		}
	}
}

func TestLegacyVehicleDocumentsRequireRecordedOwner(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	pid, vid, _ := seasonFixture(t, h, "")
	other := createIntegrationPerson(t, h)
	t.Cleanup(func() {
		c := context.Background()
		_ = purgeExec(c, h.Pool, `DELETE FROM handover_protocols WHERE vehicle_id=$1`, vid)
		_ = purgeExec(c, h.Pool, `DELETE FROM vehicles WHERE id=$1`, vid)
		_ = purgeExec(c, h.Pool, `DELETE FROM persons WHERE id=$1`, pid)
	})
	var old time.Time
	if err := h.Pool.QueryRow(ctx, `SELECT applied_at - interval '1 second' FROM schema_migrations
		WHERE version='076_owner_snapshot.sql'`).Scan(&old); err != nil {
		t.Fatal(err)
	}
	var legacyID, photoID, currentID int64
	if err := h.Pool.QueryRow(ctx, `INSERT INTO handover_protocols(vehicle_id,direction,notes,signer_name,created_at)
		VALUES ($1,'einlagerung','legacy-note','legacy-signer',$2) RETURNING id`, vid, old).Scan(&legacyID); err != nil {
		t.Fatal(err)
	}
	if err := h.Pool.QueryRow(ctx, `INSERT INTO vehicle_photos(vehicle_id,handover_id,filename,content_type,byte_size,data)
		VALUES ($1,$2,'legacy-photo','image/png',1,'x') RETURNING id`, vid, legacyID).Scan(&photoID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO attachments(vehicle_id,person_id,filename,content_type,byte_size,data,created_at)
		VALUES ($1,NULL,'legacy-vehicle.txt','text/plain',1,'x',$3),(NULL,$2,'direct-person.txt','text/plain',1,'y',$3)`,
		vid, pid, old); err != nil {
		t.Fatal(err)
	}
	var pickupAt time.Time
	if err := h.Pool.QueryRow(ctx, `INSERT INTO handover_protocols(vehicle_id,direction,notes)
		VALUES ($1,'auslagerung','recorded-note') RETURNING id,created_at`, vid).Scan(&currentID, &pickupAt); err != nil {
		t.Fatal(err)
	}
	before, err := h.previousEinlagerung(ctx, vid, currentID, pickupAt)
	if err != nil || before != nil {
		t.Fatalf("pickup comparison included unverified intake: %v, %v", before, err)
	}
	for _, owner := range []int64{pid, other} {
		z := personArchive(t, h, owner)
		protocols := personArchiveFile(t, z, "uebergaben.json")
		attachments := personArchiveFile(t, z, "anhaenge.json")
		photos := personArchiveFile(t, z, "fotos.json")
		if strings.Contains(protocols, "legacy-") || strings.Contains(attachments, "legacy-") || strings.Contains(photos, "legacy-") {
			t.Fatalf("unverified metadata in export for %d", owner)
		}
		if strings.Contains(attachments, "direct-person.txt") != (owner == pid) || strings.Contains(protocols, "recorded-note") != (owner == pid) {
			t.Fatalf("wrong owner for recorded documents: %d", owner)
		}
		var directFile bool
		for _, f := range z.File {
			if strings.HasSuffix(f.Name, "-direct-person.txt") {
				directFile = true
			}
			if strings.Contains(f.Name, "legacy-vehicle") || f.Name == "fotos/foto-"+strconv.FormatInt(photoID, 10)+".png" ||
				f.Name == "uebergaben/Uebergabeprotokoll-"+strconv.FormatInt(legacyID, 10)+".pdf" {
				t.Fatalf("unverified binary in export: %s", f.Name)
			}
		}
		if directFile != (owner == pid) {
			t.Fatalf("wrong owner for legacy directly assigned attachment: %d", owner)
		}
		w := getPortalSummary(t, h, createPortalLink(t, h, owner))
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "legacy-") ||
			strings.Contains(w.Body.String(), "recorded-note") != (owner == pid) {
			t.Fatalf("wrong portal handovers for %d: %s", owner, w.Body.String())
		}
	}
	if w := anonymize(t, h, pid); w.Code != http.StatusOK {
		t.Fatalf("erasure returned %d: %s", w.Code, w.Body.String())
	} else {
		var result struct {
			Retained struct{ Signatures, Attachments int } `json:"retained_legacy"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Retained.Signatures != 1 || result.Retained.Attachments != 1 {
			t.Fatalf("retained records: %+v, %v", result, err)
		}
	}
	var signer string
	var legacyAttachment, directAttachment bool
	if err := h.Pool.QueryRow(ctx, `SELECT signer_name,
		EXISTS (SELECT FROM attachments WHERE vehicle_id=$2 AND filename='legacy-vehicle.txt'),
		EXISTS (SELECT FROM attachments WHERE person_id=$3 AND filename='direct-person.txt')
		FROM handover_protocols WHERE id=$1`, legacyID, vid, pid).Scan(&signer, &legacyAttachment, &directAttachment); err != nil {
		t.Fatal(err)
	}
	if signer != "legacy-signer" || !legacyAttachment || directAttachment {
		t.Fatalf("wrong erasure result: signer=%q legacy attachment=%t direct attachment=%t", signer, legacyAttachment, directAttachment)
	}
}

func TestTransferredVehicleDocuments(t *testing.T) {
	h := testHandler(t)
	ctx := t.Context()
	original, vehicle, _ := seasonFixture(t, h, "")
	current := createIntegrationPerson(t, h)
	if _, err := h.Pool.Exec(ctx, `INSERT INTO attachments(vehicle_id,filename,content_type,byte_size,data)
		VALUES ($1,'original.txt','text/plain',1,'x')`, vehicle); err != nil {
		t.Fatal(err)
	}
	transfer := func(owner int64) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, `UPDATE vehicles SET person_id=$1 WHERE id=$2`, owner, vehicle); err != nil {
			t.Fatal(err)
		}
	}
	transfer(current)
	w := callJSON(h, h.DeletePerson, http.MethodDelete, "/api/persons/x", strconv.FormatInt(current, 10), nil)
	if w.Code != http.StatusConflict || !strings.Contains(personArchiveFile(t, personArchive(t, h, original), "anhaenge.json"), "original.txt") {
		t.Fatalf("transferred document not protected: %d %s", w.Code, w.Body.String())
	}
	transfer(original)
	protocol := createHandover(t, h, vehicle, `{"direction":"einlagerung"}`)
	transfer(current)
	w = uploadHandoverPhoto(t, h, protocol.ID, "vorne")
	if w.Code != http.StatusCreated {
		t.Fatalf("late upload: %d %s", w.Code, w.Body.String())
	}
	for _, owner := range []int64{original, current} {
		photos := personArchiveFile(t, personArchive(t, h, owner), "fotos.json")
		if strings.Contains(photos, "vorne.jpg") != (owner == original) {
			t.Fatalf("wrong handover photos for customer %d: %s", owner, photos)
		}
	}
}

// Feed the customer-export query a projection with the exact shape of old audit
// rows. No live audit trigger or append-only protection needs to be changed.
func TestLegacyVehicleAuditUsesOnlyRecordedOwnership(t *testing.T) {
	h := testHandler(t)
	var query string
	for _, section := range personExportSections {
		if section.Table == "audit_log" {
			query = section.SQL
			break
		}
	}
	if query == "" {
		t.Fatal("missing audit export section")
	}
	const legacy = `WITH audit_log(id,entity,entity_id,summary,changes,vehicle_owner_id,vehicle_previous_owner_id) AS (VALUES
		(1, 'vehicle', 9, 'prior summary', '{"person_id":{"old":null,"new":1}}'::jsonb, NULL::bigint, NULL::bigint),
		(2, 'vehicle', 9, 'private transfer label', '{"person_id":{"old":1,"new":2},"notes":{"old":"old note","new":"new note"}}'::jsonb, NULL, NULL),
		(3, 'vehicle', 9, 'unproven summary', '{"notes":{"old":"x","new":"y"}}'::jsonb, NULL, NULL)
	) SELECT jsonb_agg(exported_record) FROM (`
	for _, tc := range []struct {
		owner      int64
		want, hide []string
	}{
		{1, []string{"prior summary", "old note"}, []string{"new note", "unproven summary", "private transfer label"}},
		{2, []string{"new note"}, []string{"old note", "prior summary", "private transfer label", "unproven summary"}},
	} {
		var result string
		if err := h.Pool.QueryRow(t.Context(), legacy+query+") AS exported(exported_record)", tc.owner).Scan(&result); err != nil {
			t.Fatal(err)
		}
		for _, want := range tc.want {
			if !strings.Contains(result, want) {
				t.Errorf("owner %d missing %q", tc.owner, want)
			}
		}
		for _, hide := range tc.hide {
			if strings.Contains(result, hide) {
				t.Errorf("owner %d sees %q", tc.owner, hide)
			}
		}
	}
}
