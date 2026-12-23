package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/preining/parkrr/internal/auth"
	"github.com/preining/parkrr/internal/models"
)

// A named batch is carried out once. Repeated, it is answered with the first result, and
// the result can be asked for: a client whose answer got lost still has its way back.
func TestNamedSpotBatchResult(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 2)
	u := mkHallUser(t, h, "batch")
	op := spotOp(planEpoch(t, h, hallID, u), 1)
	hex := op[strings.Index(op, "-"):]
	ask := func(hall int64, op string) (int, bool, map[string]time.Time) {
		t.Helper()
		rec := settleBatch(h, hall, op, u)
		var got struct {
			Done     bool                 `json:"done"`
			Unknown  bool                 `json:"unknown"`
			Versions map[string]time.Time `json:"versions"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &got)
		if hall == hallID && got.Unknown {
			t.Errorf("%s: unknown, although no result was removed", op)
		}
		return rec.Code, got.Done, got.Versions
	}
	body := map[string]any{"op": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 5, "y": 5, "w": 2, "h": 2}}}}
	versions := func(rec *httptest.ResponseRecorder) map[string]time.Time {
		t.Helper()
		var got struct {
			Versions map[string]time.Time `json:"versions"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || len(got.Versions) != 1 {
			t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
		}
		return got.Versions
	}
	key := strconv.FormatInt(ids[0], 10)
	first := versions(batchPut(t, h, hallID, body, u))[key]
	if again := versions(batchPut(t, h, hallID, body, u))[key]; !again.Equal(first) {
		t.Errorf("the repeat wrote again: %v, first %v", again, first)
	}
	if code, done, v := ask(hallID, op); code != http.StatusOK || !done || !v[key].Equal(first) {
		t.Errorf("after: %d %v %v, want %v", code, done, v, first)
	}
	// Settled before it arrived, a batch is refused for good and writes nothing.
	late := spotOp(planEpoch(t, h, hallID, u), 2)
	for range 2 {
		if code, done, _ := ask(hallID, late); code != http.StatusOK || done {
			t.Fatalf("not arrived: %d %v", code, done)
		}
	}
	// However long ago: neither is forgotten when another batch is written or settled, only by
	// the clean-up (TestSpotBatchResultsRetire).
	if _, err := h.Pool.Exec(t.Context(), `UPDATE hall_spot_batches SET created_at = now() - interval '1 year' WHERE hall_id=$1`, hallID); err != nil {
		t.Fatal(err)
	}
	versions(batchPut(t, h, hallID, map[string]any{"op": spotOp(planEpoch(t, h, hallID, u), 3), "spots": []map[string]any{{"id": ids[1], "geometry": map[string]any{"x": 20, "y": 20, "w": 2, "h": 2}}}}, u))
	if code, done, _ := ask(hallID, spotOp(planEpoch(t, h, hallID, u), 4)); code != http.StatusOK || done {
		t.Fatalf("another one settled: %d %v", code, done)
	}
	if _, done, v := ask(hallID, op); !done || !v[key].Equal(first) {
		t.Errorf("a year later: %v %v, want %v", done, v, first)
	}
	wantConflict(t, "late", batchPut(t, h, hallID, map[string]any{"op": late, "hall_rev": 99, "spots": []map[string]any{
		{"id": ids[0], "geometry": map[string]any{"x": 9, "y": 9, "w": 2, "h": 2}}}}, u), "cancelled")
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, ids[0]).Scan(&x); err != nil || x != 5 {
		t.Errorf("the cancelled batch wrote: x=%v err=%v", x, err)
	}
	// Bound to its hall; a refused batch leaves nothing behind.
	other, _ := mkHallWithSpots(t, h, 0)
	if _, done, _ := ask(other, op); done {
		t.Error("another hall knows the batch")
	}
	bad := spotOp(planEpoch(t, h, hallID, u), 5)
	rec := batchPut(t, h, hallID, map[string]any{"op": bad, "spots": []map[string]any{
		{"id": ids[0], "geometry": map[string]any{"x": 9, "y": 9, "w": 2, "h": 2}, "expect_version": "2000-01-01T00:00:00Z"}}}, u)
	wantConflict(t, "outdated", rec, "changed")
	if _, done, _ := ask(hallID, bad); done {
		t.Error("a refused batch counts as carried out")
	}
	for _, name := range []string{"x", op + "0", hex[1:], "-" + op, "00" + hex, strings.Repeat("9", 19) + hex, "0-" + strings.Repeat("0A", 16)} {
		if code, _, _ := ask(hallID, name); code != http.StatusBadRequest {
			t.Errorf("op %q: %d", name, code)
		}
	}
	if rec := batchPut(t, h, hallID, map[string]any{"op": "x", "spots": body["spots"]}); rec.Code != http.StatusBadRequest {
		t.Errorf("invalid op: %d", rec.Code)
	}
	if code, _, _ := ask(1<<40, op); code != http.StatusNotFound {
		t.Errorf("unknown hall: %d", code)
	}
	if rec := settleBatch(h, hallID, op); rec.Code != http.StatusUnauthorized {
		t.Errorf("nobody signed in: %d", rec.Code)
	}
}

// Canceling keeps nothing about the request, which the server has never seen, and is final
// all the same: the epoch is part of its name, so it is refused however late and however it
// is sent, and so is any other its user named before. A plan loaded since carries the new epoch.
// What another user has prepared from an older plan goes through all the same.
func TestCancelledSpotBatchStaysRefused(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 1)
	other, otherIDs := mkHallWithSpots(t, h, 1)
	u, colleague := mkHallUser(t, h, "cancels"), mkHallUser(t, h, "colleague")
	putAs := func(as *models.User, hall, spot int64, op string, x int) *httptest.ResponseRecorder {
		return batchPut(t, h, hall, map[string]any{"op": op, "spots": []map[string]any{{"id": spot, "geometry": map[string]any{"x": x, "y": 5, "w": 2, "h": 2}}}}, as)
	}
	put := func(hall, spot int64, op string, x int) *httptest.ResponseRecorder {
		return putAs(u, hall, spot, op, x)
	}
	ask := func(op string) *httptest.ResponseRecorder { return settleBatch(h, hallID, op, u) }
	settle := func(op string) (done bool, epoch int64) {
		t.Helper()
		var got struct {
			Done  bool  `json:"done"`
			Epoch int64 `json:"batch_epoch"`
		}
		if rec := ask(op); rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil {
			t.Fatalf("settle: %d %s", rec.Code, rec.Body.String())
		}
		return got.Done, got.Epoch
	}
	first := planEpoch(t, h, hallID, u)
	carriedOut, prepared := spotOp(first, 1), spotOp(planEpoch(t, h, hallID, colleague), 70)
	if rec := put(hallID, ids[0], carriedOut, 1); rec.Code != http.StatusOK {
		t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
	}
	var cancelled []string
	last := first
	for n := 2; n < 12; n++ {
		op := spotOp(last, n)
		done, epoch := settle(op)
		if done || epoch <= last {
			t.Fatalf("settle %d: done %v, epoch %d after %d", n, done, epoch, last)
		}
		cancelled, last = append(cancelled, op), epoch
	}
	// Asked again, or about one that was refused before: the answer is the same, and no plan
	// loaded since becomes outdated by it.
	for _, op := range append(cancelled, spotOp(first, 99)) {
		if done, epoch := settle(op); done || epoch != last {
			t.Errorf("asked again: done %v, epoch %d, want %d", done, epoch, last)
		}
	}
	if done, _ := settle(carriedOut); !done {
		t.Error("the batch carried out counts as not")
	}
	if now := planEpoch(t, h, hallID, u); now != last {
		t.Errorf("the plan carries epoch %d, want %d", now, last)
	}
	if now := planEpoch(t, h, hallID, colleague); now != first {
		t.Errorf("the colleague's plan carries epoch %d, want it to stay %d", now, first)
	}
	for _, op := range append(cancelled, spotOp(first, 99), spotOp(last-1, 98)) {
		wantConflict(t, "named before the epoch was raised", put(hallID, ids[0], op, 9), "cancelled")
	}
	// What was carried out is known still, also to a repeat.
	if rec := put(hallID, ids[0], carriedOut, 9); rec.Code != http.StatusOK {
		t.Errorf("repeat of the batch carried out: %d %s", rec.Code, rec.Body.String())
	}
	var rows int
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM hall_spot_batches WHERE hall_id=$1), (SELECT (geometry->>'x')::float8 FROM spots WHERE id=$2)`, hallID, ids[0]).Scan(&rows, &x); err != nil || rows != 1 || x != 1 {
		t.Errorf("%d rows kept, want 1; x=%v, want 1 (%v)", rows, x, err)
	}
	// An epoch no plan can have carried would outlive its cancellation.
	future := spotOp(time.Now().Add(time.Hour).UnixMicro(), 13)
	if rec := put(hallID, ids[0], future, 9); rec.Code != http.StatusBadRequest {
		t.Errorf("from the future: %d %s", rec.Code, rec.Body.String())
	}
	if rec := ask(future); rec.Code != http.StatusBadRequest {
		t.Errorf("settled from the future: %d %s", rec.Code, rec.Body.String())
	}
	if rec := put(hallID, ids[0], spotOp(last, 12), 12); rec.Code != http.StatusOK {
		t.Errorf("from the new plan: %d %s", rec.Code, rec.Body.String())
	}
	// Prepared by somebody else before all these cancellations, sent after them. Their own
	// cancellation counts for them, and again for nobody else.
	if rec := putAs(colleague, hallID, ids[0], prepared, 14); rec.Code != http.StatusOK {
		t.Errorf("a colleague's: %d %s", rec.Code, rec.Body.String())
	}
	if rec := settleBatch(h, hallID, spotOp(first, 71), colleague); rec.Code != http.StatusOK {
		t.Errorf("the colleague cancels: %d %s", rec.Code, rec.Body.String())
	}
	wantConflict(t, "cancelled by the colleague", putAs(colleague, hallID, ids[0], spotOp(first, 71), 9), "cancelled")
	if rec := put(hallID, ids[0], spotOp(last, 15), 16); rec.Code != http.StatusOK {
		t.Errorf("after the colleague's cancellation: %d %s", rec.Code, rec.Body.String())
	}
	// Another hall has its own epoch.
	if rec := put(other, otherIDs[0], spotOp(planEpoch(t, h, other, u), 3), 3); rec.Code != http.StatusOK {
		t.Errorf("another hall: %d %s", rec.Code, rec.Body.String())
	}
}

// Two accounts in one browser: the page of the first asks about its request while the second is
// signed in. The request may still arrive as the first one's, so nothing is said to be final and
// nothing of the second one's is refused. Nor is a request of that page carried out as the second
// one's: settled by the first one later, it could still arrive.
func TestSettleOnlyOwnSpotBatches(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 1)
	first, second := mkHallUser(t, h, "first"), mkHallUser(t, h, "second")
	before := planEpoch(t, h, hallID, first)
	op := spotOp(before, 1)
	page := fmt.Sprintf(`{"user_id":%d}`, first.ID)
	wantConflict(t, "asked under another account", settleBatchBody(h, hallID, op, page, second), "other_user")
	wantConflict(t, "without saying whose", settleBatchBody(h, hallID, op, `{}`, second), "other_user")
	if rec := settleBatchBody(h, hallID, op, ``, second); rec.Code != http.StatusBadRequest {
		t.Errorf("no body: %d %s", rec.Code, rec.Body.String())
	}
	for _, u := range []*models.User{first, second} {
		if now := planEpoch(t, h, hallID, u); now != before {
			t.Errorf("%s: epoch %d, want it to stay %d", u.Username, now, before)
		}
	}
	put := map[string]any{"op": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 7, "y": 5, "w": 2, "h": 2}}}}
	theirs := maps.Clone(put)
	theirs["user_id"] = first.ID
	wantConflict(t, "sent under another account", batchPut(t, h, hallID, theirs, second), "other_user")
	theirs["user_id"] = 0
	wantConflict(t, "sent without saying whose", batchPut(t, h, hallID, theirs, second), "other_user")
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, ids[0]).Scan(&x); err != nil || x == 7 {
		t.Errorf("carried out under another account: x=%v err=%v", x, err)
	}
	if rec := batchPut(t, h, hallID, put, first); rec.Code != http.StatusOK {
		t.Fatalf("arriving late: %d %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Done bool `json:"done"`
	}
	if rec := settleBatch(h, hallID, op, first); rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || !got.Done {
		t.Errorf("asked by the right one: %d %s", rec.Code, rec.Body.String())
	}
	// Someone else knows its name by now, from a log for example. It is a name like any other to
	// them: asked about, used or taken back, it does not even show that there is such a batch.
	third := mkHallUser(t, h, "third")
	back := map[string]any{"undo_of": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 1, "y": 5, "w": 2, "h": 2}}}}
	answers := func(name string) (out []string) {
		t.Helper()
		u := mkHallUser(t, h, "outsider")
		undo := maps.Clone(back)
		undo["op"], undo["undo_of"] = spotOp(planEpoch(t, h, hallID, u), 2), name
		for _, rec := range []*httptest.ResponseRecorder{batchPut(t, h, hallID, undo, u), settleBatch(h, hallID, name, u)} {
			out = append(out, strconv.Itoa(rec.Code)+regexp.MustCompile(`"batch_epoch":\d+`).ReplaceAllString(rec.Body.String(), ""))
		}
		return out
	}
	if known, none := answers(op), answers(spotOp(before, 77)); !slices.Equal(known, none) || !strings.HasPrefix(none[0], "409") || !strings.Contains(none[1], `"done":false`) {
		t.Errorf("another one's batch answers %v, one that never was %v", known, none)
	}
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, ids[0]).Scan(&x); err != nil || x != 7 {
		t.Errorf("the spot stands at %v (%v), want 7", x, err)
	}
	same := maps.Clone(put)
	same["spots"] = []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 9, "y": 5, "w": 2, "h": 2}}}
	if rec := batchPut(t, h, hallID, same, third); rec.Code != http.StatusOK {
		t.Errorf("a batch of one's own by the same name: %d %s", rec.Code, rec.Body.String())
	}
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, ids[0]).Scan(&x); err != nil || x != 9 {
		t.Errorf("the spot stands at %v (%v), want 9", x, err)
	}
	if rec := settleBatch(h, hallID, op, first); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"done":true`) {
		t.Errorf("asked by the right one again: %d %s", rec.Code, rec.Body.String())
	}
	back["op"] = spotOp(planEpoch(t, h, hallID, first), 2)
	if rec := batchPut(t, h, hallID, back, first); rec.Code != http.StatusOK {
		t.Errorf("taken back by the right one: %d %s", rec.Code, rec.Body.String())
	}
}

// A restored backup knows neither the cancellations nor the results since it was made; a page
// left open does. Nothing named before the restore is carried out after it.
func TestRestoreRefusesEarlierSpotBatches(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 1)
	u := mkHallUser(t, h, "restore")
	put := func(op string) *httptest.ResponseRecorder {
		return batchPut(t, h, hallID, map[string]any{"op": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": 7, "y": 5, "w": 2, "h": 2}}}}, u)
	}
	// Also what the user themself cancelled: the backup knows their epoch as little.
	if rec := settleBatch(h, hallID, spotOp(planEpoch(t, h, hallID, u), 1), u); rec.Code != http.StatusOK {
		t.Fatalf("settle: %d %s", rec.Code, rec.Body.String())
	}
	own := planEpoch(t, h, hallID, u)
	var heard int64
	if err := h.Pool.QueryRow(t.Context(), `UPDATE halls SET batch_epoch=`+batchEpochRaised+` WHERE id=$1 RETURNING batch_epoch`, hallID).Scan(&heard); err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{`UPDATE halls SET batch_epoch=0 WHERE id=$1`, `DELETE FROM hall_user_epochs WHERE hall_id=$1`} {
		if _, err := h.Pool.Exec(t.Context(), sql, hallID); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.reconcileSchemaAfterRestore(t.Context()); err != nil {
		t.Fatal(err)
	}
	for n, epoch := range []int64{0, own, heard} {
		wantConflict(t, "named before the restore", put(spotOp(epoch, n)), "cancelled")
	}
	if rec := put(spotOp(planEpoch(t, h, hallID, u), 9)); rec.Code != http.StatusOK {
		t.Errorf("after the restore: %d %s", rec.Code, rec.Body.String())
	}
	// The clock was set back since the user cancelled: their epoch, in the backup, is ahead of it.
	if _, err := h.Pool.Exec(t.Context(), `INSERT INTO hall_user_epochs (hall_id, user_id, epoch) VALUES ($1, $2, `+batchEpochClock+` + 3600000000)`, hallID, u.ID); err != nil {
		t.Fatal(err)
	}
	ahead := planEpoch(t, h, hallID, u)
	if err := h.reconcileSchemaAfterRestore(t.Context()); err != nil {
		t.Fatal(err)
	}
	if now := planEpoch(t, h, hallID, u); now <= ahead {
		t.Errorf("epoch %d after a restore, want it above %d", now, ahead)
	}
	wantConflict(t, "named before the clock was set back", put(spotOp(ahead, 10)), "cancelled")
}

// spotOp is the name of a batch, as the hall view makes it.
func spotOp(epoch int64, n int) string { return fmt.Sprintf("%d-%032x", epoch, n) }

// planEpoch is the batch_epoch the hall's plan carries, for the user who loads it.
func planEpoch(t *testing.T, h *Handler, hallID int64, as ...*models.User) int64 {
	t.Helper()
	var got struct {
		Epoch *int64 `json:"batch_epoch"`
	}
	plan := func(w http.ResponseWriter, r *http.Request) { h.GetHallPlan(w, signedIn(r, as)) }
	if rec := callJSONRaw(h, plan, http.MethodGet, "/", idStr(hallID), ""); rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Epoch == nil {
		t.Fatalf("plan: %d %s", rec.Code, rec.Body.String())
	}
	return *got.Epoch
}

// A batch and the question what became of it at the same time: carried out and said so, or
// refused and said so.
func TestSettleSpotBatchRace(t *testing.T) {
	h := testHandler(t)
	hallID, ids := mkHallWithSpots(t, h, 1)
	u := mkHallUser(t, h, "race")
	for i := range 20 {
		op := spotOp(planEpoch(t, h, hallID, u), i+1)
		var put, settled *httptest.ResponseRecorder
		var wg sync.WaitGroup
		wg.Go(func() {
			put = batchPut(t, h, hallID, map[string]any{"op": op, "spots": []map[string]any{{"id": ids[0], "geometry": map[string]any{"x": i, "y": 5, "w": 2, "h": 2}}}}, u)
		})
		wg.Go(func() { settled = settleBatch(h, hallID, op, u) })
		wg.Wait()
		var got struct {
			Done bool `json:"done"`
		}
		if err := json.Unmarshal(settled.Body.Bytes(), &got); err != nil || settled.Code != http.StatusOK || got.Done != (put.Code == http.StatusOK) || (!got.Done && put.Code != http.StatusConflict) {
			t.Fatalf("batch %d %s, settled %d %s", put.Code, put.Body.String(), settled.Code, settled.Body.String())
		}
	}
}

// The building plan under a layout is the editors': nobody else is sent it.
func TestBuildingPlanOnlyForEditors(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hall := testHall(t, h, garage, "Unterlage", `{"Wm":9,"plan":{"href":"`+tinyPNGDataURL(t)+`"}}`)
	testHall(t, h, garage, "Leer", `null`)
	for _, c := range []struct {
		user models.User
		want bool
	}{{models.User{IsAdmin: true}, true}, {models.User{Role: models.RoleEditor}, true}, {models.User{Role: models.RoleHall}, false}, {models.User{Role: "viewer"}, false}} {
		for name, read := range map[string]struct {
			fn http.HandlerFunc
			id int64
		}{"plan": {h.GetHallPlan, hall}, "list": {h.ListHalls, garage}} {
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.SetPathValue("id", strconv.FormatInt(read.id, 10))
			rec := httptest.NewRecorder()
			read.fn(rec, req.WithContext(auth.ContextWithUser(req.Context(), &c.user)))
			body := rec.Body.String()
			if rec.Code != http.StatusOK || !strings.Contains(body, `"Wm"`) || strings.Contains(body, "base64") != c.want {
				t.Errorf("%s as %q (admin %v): %d %s", name, c.user.Role, c.user.IsAdmin, rec.Code, body)
			}
		}
	}
}

// Undo of an arrangement puts a vehicle back only as long as its removal by that
// arrangement is the last thing that happened to it; otherwise nothing is taken back.
func TestBatchUndoBoundToItsRemoval(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Batch-Undo", `{}`)
	hall := strconv.FormatInt(hallID, 10)
	other := testSpot(t, h, hallID, "Nachbar", `{"x":20,"y":1,"w":5,"h":2}`)
	_, vid, _ := seasonFixture(t, h, "")
	place := func(x int) int64 {
		t.Helper()
		w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", hall,
			`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":`+strconv.Itoa(x)+`,"y":1,"w":5,"h":2}}`)
		var got struct {
			ID int64 `json:"id"`
		}
		if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("place: %d %s", w.Code, w.Body.String())
		}
		return got.ID
	}
	remove := func(spot int64) string {
		t.Helper()
		op := spotOp(planEpoch(t, h, hallID), int(spot))
		if rec := batchPut(t, h, hallID, map[string]any{"op": op, "remove": []map[string]any{{"id": spot, "vehicle_id": vid}}}); rec.Code != http.StatusOK {
			t.Fatalf("remove: %d %s", rec.Code, rec.Body.String())
		}
		return op
	}
	undo := func(spot int64, op string) *httptest.ResponseRecorder {
		return batchPut(t, h, hallID, map[string]any{
			"undo_of": op,
			"spots":   []map[string]any{{"id": other, "geometry": map[string]any{"x": 30, "y": 1, "w": 5, "h": 2}}},
			"place":   []map[string]any{{"vehicle_id": vid, "undo_of_spot": spot, "geometry": map[string]any{"x": 1, "y": 1, "w": 5, "h": 2}}}})
	}
	first := place(1)
	firstOp := remove(first)
	second := place(10)
	secondOp := remove(second)
	wantConflict(t, "superseded undo", undo(first, firstOp), "changed")
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, other).Scan(&x); err != nil || x != 20 {
		t.Errorf("the refused undo moved the neighbor: x=%v err=%v", x, err)
	}
	if rec := undo(second, secondOp); rec.Code != http.StatusOK {
		t.Errorf("undo of the last removal: %d %s", rec.Code, rec.Body.String())
	}
}

// A page left open while an older backup was restored still offers to take back a removal the
// backup does not know. The vehicle may have left the same spot there as well, on another
// occasion: nothing is put back.
func TestBatchUndoRefusedAfterRestore(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Rücksicherung", `{}`)
	_, vid, _ := seasonFixture(t, h, "")
	spot := testSpot(t, h, hallID, "Platz", `{"x":1,"y":1,"w":5,"h":2}`)
	occupy := func(on any) {
		t.Helper()
		if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET spot_id=$2 WHERE id=$1`, vid, on); err != nil {
			t.Fatal(err)
		}
	}
	undo := func(n int, op any) *httptest.ResponseRecorder {
		body := map[string]any{"op": spotOp(planEpoch(t, h, hallID), n), "undo_of": op,
			"place": []map[string]any{{"vehicle_id": vid, "undo_of_spot": spot, "geometry": map[string]any{"x": 30, "y": 1, "w": 5, "h": 2}}}}
		if op == nil {
			delete(body, "undo_of")
		}
		return batchPut(t, h, hallID, body)
	}
	// The backup: the vehicle has left the spot once. Where it stood later is free.
	occupy(spot)
	occupy(nil)
	gone := spotOp(planEpoch(t, h, hallID), 1)
	wantConflict(t, "a removal the backup does not know", undo(2, gone), "changed")
	for name, op := range map[string]any{"none named": nil, "empty": "", "no name": "x"} {
		if rec := undo(3, op); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body.String())
		}
	}
	var on *int64
	if err := h.Pool.QueryRow(t.Context(), `SELECT spot_id FROM vehicles WHERE id=$1`, vid).Scan(&on); err != nil || on != nil {
		t.Errorf("the vehicle stands on %v (%v), want nowhere", on, err)
	}
	// Another hall's removal is none of this one.
	other := testHall(t, h, garage, "Andere", `{}`)
	otherSpot, otherOp := testSpot(t, h, other, "Leer", `{"x":1,"y":1,"w":5,"h":2}`), spotOp(planEpoch(t, h, other), 4)
	if rec := batchPut(t, h, other, map[string]any{"op": otherOp, "remove": []map[string]any{{"id": otherSpot}}}); rec.Code != http.StatusOK {
		t.Fatalf("remove elsewhere: %d %s", rec.Code, rec.Body.String())
	}
	wantConflict(t, "another hall's removal", undo(5, otherOp), "changed")
}

// The plan names the vehicles that could not be placed again once they are taken off it: the
// end of a settled Pauschale archives a vehicle and leaves it on its spot.
func TestHallPlanNamesClosedVehicles(t *testing.T) {
	h := testHandler(t)
	garage, _ := testGarage(t, h)
	hallID := testHall(t, h, garage, "Archiv", `{}`)
	testSpot(t, h, hallID, "Leer", `{"x":20,"y":1,"w":5,"h":2}`)
	_, vid, _ := seasonFixture(t, h, "")
	if w := callJSONRaw(h, h.PlaceVehicle, http.MethodPost, "/api/halls/x/placements", strconv.FormatInt(hallID, 10),
		`{"vehicle_id":`+idStr(vid)+`,"geometry":{"x":1,"y":1,"w":5,"h":2}}`); w.Code != http.StatusCreated {
		t.Fatalf("place: %d %s", w.Code, w.Body.String())
	}
	for _, archived := range []bool{false, true} {
		if _, err := h.Pool.Exec(t.Context(), `UPDATE vehicles SET archived=$1 WHERE id=$2`, archived, vid); err != nil {
			t.Fatal(err)
		}
		spots, err := spotsOfHall(t.Context(), h.Pool, hallID)
		if err != nil || len(spots) != 2 {
			t.Fatalf("spots: %v %v", spots, err)
		}
		for _, s := range spots {
			if want := archived && s.VehicleID != nil; s.VehicleClosed != want {
				t.Errorf("archived %v: %q closed %v, want %v", archived, s.Label, s.VehicleClosed, want)
			}
		}
	}
}

// A hall made after an older backup was restored can have the id of one that is gone. What a
// page still open from then settles was named before the hall was made: it stops nobody here.
func TestNewHallIgnoresEarlierSpotBatches(t *testing.T) {
	h := testHandler(t)
	var before int64
	if err := h.Pool.QueryRow(t.Context(), `SELECT `+batchEpochClock).Scan(&before); err != nil {
		t.Fatal(err)
	}
	hallID, spots := mkHallWithSpots(t, h, 1)
	u := mkHallUser(t, h, "new-hall")
	epoch := planEpoch(t, h, hallID, u)
	if epoch <= before {
		t.Fatalf("a new hall starts at %d, want it after %d", epoch, before)
	}
	for _, earlier := range []int64{0, before} {
		op := strconv.FormatInt(earlier, 10) + "-" + strings.Repeat("a", 32)
		rec := settleBatch(h, hallID, op, u)
		if rec.Code != http.StatusOK || planEpoch(t, h, hallID, u) != epoch {
			t.Errorf("settling %s: %d %s, epoch %d, want it to stay %d", op, rec.Code, rec.Body.String(), planEpoch(t, h, hallID, u), epoch)
		}
	}
	if rec := batchPut(t, h, hallID, map[string]any{"op": strconv.FormatInt(epoch, 10) + "-" + strings.Repeat("b", 32),
		"spots": []map[string]any{{"id": spots[0], "geometry": map[string]any{"x": 60, "y": 5, "w": 2, "h": 2}}}}, u); rec.Code != http.StatusOK {
		t.Errorf("work prepared here: %d %s", rec.Code, rec.Body.String())
	}
}

// Results go after 90 days, but only once a repeat is refused: it must not be carried out as a
// new batch. A hall used less than half a day ago is left alone, for another 30 days at most.
func TestSpotBatchResultsRetire(t *testing.T) {
	h := testHandler(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const old = `(extract(epoch FROM now() - interval '120 days') * 1000000)::bigint`
	type hall struct {
		id, spot int64
		ops      []string
	}
	put := func(l hall, op string, x int) *httptest.ResponseRecorder {
		return batchPut(t, h, l.id, map[string]any{"op": op, "spots": []map[string]any{{"id": l.spot, "geometry": map[string]any{"x": x, "y": 5, "w": 2, "h": 2}}}})
	}
	// A hall from before with one batch per age.
	setup := func(ages ...string) hall {
		t.Helper()
		id, spots := mkHallWithSpots(t, h, 1)
		l := hall{id: id, spot: spots[0]}
		exec(`UPDATE halls SET batch_epoch = `+old+` WHERE id=$1`, id)
		for i, age := range ages {
			op := spotOp(planEpoch(t, h, id), i)
			if rec := put(l, op, 10*i); rec.Code != http.StatusOK {
				t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
			}
			exec(`UPDATE hall_spot_batches SET created_at = now() - $3::interval WHERE hall_id=$1 AND op=$2`, id, op, age)
			l.ops = append(l.ops, op)
		}
		return l
	}
	kept := func(l hall) (n int) {
		t.Helper()
		if err := h.Pool.QueryRow(t.Context(), `SELECT count(*) FROM hall_spot_batches WHERE hall_id=$1`, l.id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	quiet, busy, held := setup("100 days", "80 days", "13 hours"), setup("100 days", "1 hour"), setup("100 days", "2 days")
	// A result that could go at once, in a hall that is being deleted: left to that.
	leaving := setup("100 days")
	exec(`UPDATE halls SET batch_epoch = `+batchEpochRaised+` WHERE id=$1`, leaving.id)
	raised, young, overdue := setup("100 days"), setup("80 days"), setup("121 days", "1 hour")
	exec(`UPDATE halls SET batch_epoch = `+old+` + 1 WHERE id=$1`, young.id)
	exec(`UPDATE halls SET batch_epoch = `+batchEpochRaised+` WHERE id=$1`, raised.id)
	exec(`INSERT INTO hall_spot_batches (hall_id, op, versions, placed, created_at) VALUES ($1, $2, '{}', '[]', now() - interval '100 days')`, raised.id, strings.Repeat("ab", 16))
	// Named after a cancellation: by an epoch of the user's own, above the hall's.
	own := setup("100 days")
	u := mkHallUser(t, h, "retire")
	if rec := settleBatch(h, own.id, spotOp(planEpoch(t, h, own.id, u), 1), u); rec.Code != http.StatusOK {
		t.Fatalf("settle: %d %s", rec.Code, rec.Body.String())
	}
	planSeq := func(hallID int64) int64 {
		t.Helper()
		var plan struct {
			Seq *int64 `json:"batch_seq"`
		}
		rec := callJSONRaw(h, func(w http.ResponseWriter, r *http.Request) { h.GetHallPlan(w, signedIn(r, []*models.User{u})) }, http.MethodGet, "/", idStr(hallID), "")
		if json.Unmarshal(rec.Body.Bytes(), &plan) != nil || plan.Seq == nil {
			t.Fatalf("plan: %d %s", rec.Code, rec.Body.String())
		}
		return *plan.Seq
	}
	mine, heard := spotOp(planEpoch(t, h, own.id, u), 2), planSeq(own.id)
	repeat := func() *httptest.ResponseRecorder {
		return batchPut(t, h, own.id, map[string]any{"op": mine, "spots": []map[string]any{{"id": own.spot, "geometry": map[string]any{"x": 30, "y": 5, "w": 2, "h": 2}}}}, u)
	}
	if rec := repeat(); rec.Code != http.StatusOK {
		t.Fatalf("batch: %d %s", rec.Code, rec.Body.String())
	}
	exec(`UPDATE hall_spot_batches SET created_at = now() - interval '100 days' WHERE hall_id=$1`, own.id)
	was := map[int64]int64{}
	for _, l := range []hall{busy, held, raised, young} {
		was[l.id] = planEpoch(t, h, l.id)
	}
	// held: a batch is being written there.
	tx, err := h.Pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, _, err := lockHallPlacements(t.Context(), tx, held.id); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), `SELECT 1 FROM halls WHERE id=$1 FOR UPDATE`, leaving.id); err != nil {
		t.Fatal(err)
	}
	if _, err := RetireSpotBatches(t.Context(), h.Pool); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name string
		l    hall
		want int
	}{{"quiet", quiet, 2}, {"busy", busy, 2}, {"held", held, 2}, {"leaving", leaving, 1}, {"raised", raised, 0}, {"young", young, 1}, {"overdue", overdue, 1}, {"own", own, 0}} {
		if n := kept(c.l); n != c.want {
			t.Errorf("%s: %d results kept, want %d", c.name, n, c.want)
		}
		if epoch, ok := was[c.l.id]; ok && planEpoch(t, h, c.l.id) != epoch {
			t.Errorf("%s: the epoch was raised", c.name)
		}
	}
	if err := tx.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	// The one removed is refused, the ones kept are answered with what they wrote.
	wantConflict(t, "repeat of a removed one", put(quiet, quiet.ops[0], 50), "cancelled")
	wantConflict(t, "repeat of one named by the user's own epoch", repeat(), "cancelled")
	// Asked about, nobody can say any more what became of it: not that it was not carried out.
	// A name since then that never arrived is known not to have been.
	// The numbers tell that apart: a batch has a higher one than its page had heard. No clock does.
	// One named by an epoch that was never given up cannot have been removed, whatever the number.
	fresh := spotOp(planEpoch(t, h, own.id, u), 5)
	for _, c := range []struct {
		op      string
		after   int64
		unknown bool
	}{{mine, heard, true}, {mine, 0, true}, {mine, planSeq(own.id), false}, {fresh, heard, false}, {fresh, 0, false}} {
		rec := settleBatchBody(h, own.id, c.op, fmt.Sprintf(`{"user_id":%d,"after_seq":%d}`, u.ID, c.after), u)
		if want := fmt.Sprintf(`"batch_seq":%d,"done":false,"unknown":%v`, planSeq(own.id), c.unknown); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("%s, sent after %d: %d %s, want %s", c.op, c.after, rec.Code, rec.Body.String(), want)
		}
	}
	if now := planSeq(own.id); now <= heard {
		t.Errorf("the plan says %d after the removal, had said %d before the batch", now, heard)
	}
	for _, op := range quiet.ops[1:] {
		if rec := put(quiet, op, 50); rec.Code != http.StatusOK {
			t.Errorf("repeat of one kept: %d %s", rec.Code, rec.Body.String())
		}
	}
	var x float64
	if err := h.Pool.QueryRow(t.Context(), `SELECT (geometry->>'x')::float8 FROM spots WHERE id=$1`, quiet.spot).Scan(&x); err != nil || x != 20 {
		t.Errorf("a repeat was carried out: x=%v err=%v", x, err)
	}
	// Raised once, not with every run.
	epoch := planEpoch(t, h, quiet.id)
	if _, err := RetireSpotBatches(t.Context(), h.Pool); err != nil {
		t.Fatal(err)
	}
	if now := planEpoch(t, h, quiet.id); now != epoch || kept(quiet) != 2 || kept(held) != 1 {
		t.Errorf("second run: epoch %d after %d, %d and %d results kept, want 2 and 1", now, epoch, kept(quiet), kept(held))
	}
	if rec := put(quiet, spotOp(epoch, 9), 60); rec.Code != http.StatusOK {
		t.Errorf("from the new plan: %d %s", rec.Code, rec.Body.String())
	}
}
