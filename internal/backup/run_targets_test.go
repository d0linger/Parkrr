package backup

import (
	"bufio"
	"context"
	"crypto/md5" // #nosec G501 -- S3 defines the ETag as MD5
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/preining/parkrr/internal/database"
)

const runTestKey = "backup-run-test-key"

// backupRunPool returns the migrated test database and the URL to dump it with. The
// status row is put back afterwards.
func backupRunPool(t *testing.T) (context.Context, *pgxpool.Pool, string) {
	t.Helper()
	raw := os.Getenv("PARKRR_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("PARKRR_TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	t.Cleanup(cancel)
	pool, err := database.Connect(ctx, raw)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := database.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	before, err := LoadStatus(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `UPDATE backup_status SET last_volume_at=$1, last_volume_size=$2,
			last_volume_ok=$3, restore_tested_at=$4, last_s3_at=$5, last_s3_ok=$6 WHERE id=1`,
			before.LastVolumeAt, before.LastVolumeSize, before.LastVolumeOK, before.RestoreTestedAt, before.LastS3At, before.LastS3OK); err != nil {
			t.Error(err)
		}
	})
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Del("pool_max_conns") // for the pool only, libpq refuses it
	u.RawQuery = q.Encode()
	return ctx, pool, u.String()
}

// needPostgresTools skips where the PostgreSQL programs are missing. CI installs them, so
// there a missing one is a failure: skipped, these tests would prove nothing.
func needPostgresTools(t *testing.T) {
	t.Helper()
	for _, tool := range []string{"pg_dump", "pg_restore"} {
		if _, err := exec.LookPath(tool); err != nil {
			if os.Getenv("CI") != "" {
				t.Fatalf("%s is not installed", tool)
			}
			t.Skipf("%s is not installed", tool)
		}
	}
}

func otherDatabase(t *testing.T, dbURL, name string) string {
	t.Helper()
	u, err := url.Parse(dbURL)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	return u.String()
}

func writeFile(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func archivesIn(t *testing.T, dir, pattern string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, pattern))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// The leftover of an earlier run is as large as the database. It has to go before the new
// dump is written: on a full volume the dump fails, and the space would never come back.
func TestRunVolumeFreesTheLeftoverBeforeDumping(t *testing.T) {
	ctx, pool, dbURL := backupRunPool(t)
	dir := t.TempDir()
	left := writeFile(t, dir, "parkrr-2026-08-01-030000.dump.enc.part")
	unverified := writeFile(t, dir, "parkrr-2026-08-02-030000.unverified.dump.enc.part")
	good := writeFile(t, dir, "parkrr-2026-07-31-030000.dump.enc")

	if _, verified, err := RunVolume(ctx, pool, otherDatabase(t, dbURL, "no_such_database"), runTestKey, dir, Retention{Keep: 1}); err == nil || verified {
		t.Fatalf("the dump of a missing database: verified=%v err=%v", verified, err)
	}
	if _, err := os.Stat(left); !os.IsNotExist(err) {
		t.Errorf("the leftover still takes up its space (err=%v)", err)
	}
	if _, err := os.Stat(good); err != nil {
		t.Errorf("a finished archive was touched: %v", err)
	}
	// Written completely, only its check failed: it may be the newest usable copy.
	if _, err := os.Stat(unverified); err != nil {
		t.Errorf("the unverified archive went without a successor: %v", err)
	}
	if parts := archivesIn(t, dir, "*.part"); len(parts) != 1 {
		t.Errorf("the failed dump stayed behind: %v", parts)
	}
	if st, err := LoadStatus(ctx, pool); err != nil || st.LastVolumeOK {
		t.Errorf("status after a failed run: %+v err=%v", st, err)
	}
}

// Only a lack of space makes the next attempt fail as well, so only then the unverified
// archive has to go.
func TestOutOfSpaceKnowsVolumeAndQuota(t *testing.T) {
	for err, want := range map[error]bool{syscall.ENOSPC: true, syscall.EDQUOT: true, syscall.EIO: false} {
		if got := outOfSpace(fmt.Errorf("encrypt pg_dump: %w", err)); got != want {
			t.Errorf("%v: %v, want %v", err, got, want)
		}
	}
}

// With room for one archive only, the unverified one gives way and the run still succeeds.
func TestWriteMakesRoomOnce(t *testing.T) {
	for name, c := range map[string]struct {
		leftover bool
		errs     []error
		calls    int
		kept, ok bool
	}{
		"enough room":           {true, []error{nil}, 1, false, true},
		"room for one":          {true, []error{syscall.ENOSPC, nil}, 2, false, true},
		"too little either way": {true, []error{syscall.EDQUOT, syscall.ENOSPC}, 2, false, false},
		"nothing to give up":    {false, []error{syscall.ENOSPC}, 1, false, false},
		"another error":         {true, []error{syscall.EIO}, 1, true, false},
	} {
		dir, calls := t.TempDir(), 0
		archive := filepath.Join(dir, "parkrr-2026-08-02-030000.unverified.dump.enc.part")
		if c.leftover {
			writeFile(t, dir, filepath.Base(archive))
		}
		err := writeMakingRoom([]string{archive}, func() error { calls++; return c.errs[calls-1] })
		_, statErr := os.Stat(archive)
		if calls != c.calls || (statErr == nil) != c.kept || (err == nil) != c.ok {
			t.Errorf("%s: %d writes, archive kept=%v, err=%v", name, calls, statErr == nil, err)
		}
	}
}

// A file that appears after the start can belong to another replica that took over the
// volume, so a run removes only what it found when it began.
func TestOnlyEarlierLeftoversAreRemoved(t *testing.T) {
	dir := t.TempDir()
	half := writeFile(t, dir, "parkrr-2026-08-01-030000.dump.enc.part")
	earlier := writeFile(t, dir, "parkrr-2026-08-02-030000.unverified.dump.enc.part")
	halfWritten, unverified := leftovers(dir)
	if len(halfWritten) != 1 || halfWritten[0] != half || !slices.Contains(unverified, earlier) {
		t.Fatalf("half written %v, unverified %v", halfWritten, unverified)
	}
	// The writer of the half-written one finishes it although it lost the lock.
	if err := os.Rename(half, unverifiedName(half)); err != nil {
		t.Fatal(err)
	}
	later := writeFile(t, dir, "parkrr-2026-08-03-030000.unverified.dump.enc.part")
	removeLeftovers(unverified)
	if left := archivesIn(t, dir, "*.unverified.*"); len(left) != 1 || left[0] != later {
		t.Fatalf("left %v, want only %s", left, later)
	}
}

func TestRunVolumeWritesAVerifiedArchiveAndPrunes(t *testing.T) {
	needPostgresTools(t)
	ctx, pool, dbURL := backupRunPool(t)
	dir := t.TempDir()
	oldest := writeFile(t, dir, "parkrr-2026-07-30-030000.dump.enc")
	newer := writeFile(t, dir, "parkrr-2026-07-31-030000.dump.enc")

	size, verified, err := RunVolume(ctx, pool, dbURL, runTestKey, dir, Retention{Keep: 2})
	if err != nil || !verified || size == 0 {
		t.Fatalf("size=%d verified=%v err=%v", size, verified, err)
	}
	files := archivesIn(t, dir, "parkrr-*")
	if len(files) != 2 || files[0] != newer {
		t.Fatalf("kept %v, want %s and the new archive without %s", files, newer, oldest)
	}
	if _, err := VerifyArchiveFile(ctx, files[1], runTestKey); err != nil {
		t.Fatalf("the finished archive does not verify: %v", err)
	}
	if st, err := LoadStatus(ctx, pool); err != nil || !st.LastVolumeOK || st.LastVolumeSize != size || st.RestoreTestedAt == nil {
		t.Fatalf("status: %+v err=%v", st, err)
	}
}

// An archive that fails its check stays out of the list and pushes no good one out.
func TestRunVolumeKeepsGoodArchivesWhenTheCheckFails(t *testing.T) {
	needPostgresTools(t)
	ctx, pool, dbURL := backupRunPool(t)
	dir := t.TempDir()
	good := writeFile(t, dir, "parkrr-2026-07-31-030000.dump.enc")
	previous := writeFile(t, dir, "parkrr-2026-08-01-030000.unverified.dump.enc.part")

	// A database without Parkrr's tables dumps fine and is no usable backup.
	if _, verified, err := RunVolume(ctx, pool, otherDatabase(t, dbURL, "postgres"), runTestKey, dir, Retention{Keep: 1}); err != nil || verified {
		t.Fatalf("verified=%v err=%v", verified, err)
	}
	if files := archivesIn(t, dir, "parkrr-*.dump.enc"); len(files) != 1 || files[0] != good {
		t.Fatalf("archives after a failed check: %v", files)
	}
	if left := archivesIn(t, dir, "*.part"); len(left) != 1 || left[0] == previous {
		t.Fatalf("want only the new archive to look into: %v", left)
	}
	if st, err := LoadStatus(ctx, pool); err != nil || st.LastVolumeOK {
		t.Fatalf("status: %+v err=%v", st, err)
	}
}

// fakeS3 is a bucket in memory with the calls a backup needs. damage may change an object
// on its way in, as a broken connection would.
type fakeS3 struct {
	mu      sync.Mutex
	objects map[string][]byte
	damage  func([]byte) []byte
	onRead  func()
}

func newFakeS3(t *testing.T) (*fakeS3, S3Config) {
	t.Helper()
	f := &fakeS3{objects: map[string][]byte{}}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return f, S3Config{Endpoint: strings.TrimPrefix(srv.URL, "http://"), Bucket: "sicherung",
		AccessKey: "key", SecretKey: "secret", Region: "us-east-1", Prefix: "parkrr/"}
}

func (f *fakeS3) names() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for k := range f.objects {
		out = append(out, strings.TrimPrefix(k, "parkrr/"))
	}
	return out
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/sicherung"), "/")
	if key == "" { // list
		type content struct {
			Key          string
			Size         int
			LastModified string
		}
		var list struct {
			XMLName  xml.Name `xml:"ListBucketResult"`
			Contents []content
		}
		for k, v := range f.objects {
			if strings.HasPrefix(k, r.URL.Query().Get("prefix")) {
				list.Contents = append(list.Contents, content{k, len(v), "2026-08-01T00:00:00.000Z"})
			}
		}
		_ = xml.NewEncoder(w).Encode(list)
		return
	}
	switch r.Method {
	case http.MethodPut:
		data, err := readSigned(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if f.damage != nil {
			data = f.damage(data)
		}
		f.objects[key] = data
		w.Header().Set("ETag", etag(data))
	case http.MethodDelete:
		delete(f.objects, key)
		w.WriteHeader(http.StatusNoContent)
	default:
		if f.onRead != nil {
			f.onRead()
		}
		data, ok := f.objects[key]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("ETag", etag(data))
		http.ServeContent(w, r, "", time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC), strings.NewReader(string(data)))
	}
}

func etag(b []byte) string {
	sum := md5.Sum(b) // #nosec G401 -- S3 defines the ETag as MD5
	return `"` + hex.EncodeToString(sum[:]) + `"`
}

// readSigned undoes the chunked signature the client uses over plain HTTP.
func readSigned(r *http.Request) ([]byte, error) {
	if !strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
		return io.ReadAll(r.Body)
	}
	var out []byte
	br := bufio.NewReader(r.Body)
	for {
		head, err := br.ReadString('\n')
		if err != nil {
			return nil, err
		}
		size, err := strconv.ParseInt(strings.TrimSpace(strings.SplitN(head, ";", 2)[0]), 16, 64)
		if err != nil {
			return nil, err
		}
		if size == 0 {
			_, err := io.Copy(io.Discard, br)
			return out, err
		}
		chunk := make([]byte, size+2) // the data ends with \r\n
		if _, err := io.ReadFull(br, chunk); err != nil {
			return nil, err
		}
		out = append(out, chunk[:size]...)
	}
}

func TestRunS3UploadsAVerifiedArchiveAndPrunes(t *testing.T) {
	needPostgresTools(t)
	ctx, pool, dbURL := backupRunPool(t)
	isolateTempDir(t)
	bucket, cfg := newFakeS3(t)
	bucket.objects["parkrr/parkrr-2026-07-30-040000.dump.enc"] = []byte("old")

	name, err := RunS3(ctx, pool, dbURL, runTestKey, cfg, Retention{Keep: 1})
	if err != nil {
		t.Fatal(err)
	}
	if got := bucket.names(); len(got) != 1 || got[0] != name {
		t.Fatalf("bucket holds %v, want only %s", got, name)
	}
	if st, err := LoadStatus(ctx, pool); err != nil || !st.LastS3OK || st.LastS3At == nil {
		t.Fatalf("status: %+v err=%v", st, err)
	}
}

// An object that arrived damaged is removed again and pushes no good one out.
func TestRunS3RejectsADamagedUpload(t *testing.T) {
	needPostgresTools(t)
	ctx, pool, dbURL := backupRunPool(t)
	isolateTempDir(t)
	for name, damage := range map[string]func([]byte) []byte{
		"cut off": func(b []byte) []byte { return b[:len(b)/2] },
		"altered": func(b []byte) []byte { b[len(b)/2] ^= 1; return b },
	} {
		t.Run(name, func(t *testing.T) {
			bucket, cfg := newFakeS3(t)
			bucket.damage = damage
			const good = "parkrr-2026-07-30-040000.dump.enc"
			bucket.objects["parkrr/"+good] = []byte("old")
			if _, err := RunS3(ctx, pool, dbURL, runTestKey, cfg, Retention{Keep: 1}); err == nil {
				t.Fatal("a damaged upload counted as a backup")
			}
			if got := bucket.names(); len(got) != 1 || got[0] != good {
				t.Fatalf("bucket holds %v, want only %s", got, good)
			}
			if st, err := LoadStatus(ctx, pool); err != nil || st.LastS3OK {
				t.Fatalf("status: %+v err=%v", st, err)
			}
		})
	}
}

// One tick of the scheduler runs what is due, once, and reports a failure to a person.
func TestSchedulerTickRunsDueTargetsOnceAndAlerts(t *testing.T) {
	needPostgresTools(t)
	ctx, pool, dbURL := backupRunPool(t)
	isolateTempDir(t)
	before, err := LoadSettings(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `UPDATE backup_settings SET volume_cron=$1, s3_cron=$2 WHERE id=1`,
			before.VolumeCron, before.S3Cron); err != nil {
			t.Error(err)
		}
	})
	if _, err := pool.Exec(ctx, `UPDATE backup_settings SET volume_cron='0 3 * * *', s3_cron='0 4 * * *' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE backup_status SET last_volume_at=NULL, last_s3_at=NULL WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	bucket, cfg := newFakeS3(t)
	bucket.damage = func(b []byte) []byte { return b[:1] }
	var alerts []string
	alert := func(_ context.Context, subject, _ string) { alerts = append(alerts, subject) }
	var lastVol, lastS3 time.Time
	for range 2 {
		schedulerTick(ctx, pool, dbURL, runTestKey, dir, cfg, &lastVol, &lastS3, alert)
	}
	if files := archivesIn(t, dir, "parkrr-*.dump.enc"); len(files) != 1 {
		t.Errorf("volume archives after two ticks: %v", files)
	}
	if len(alerts) != 1 || !strings.Contains(alerts[0], "S3") {
		t.Errorf("alerts: %v, want one for S3", alerts)
	}
}

// When the run's own time is what ends the check, the object must still go.
func TestRunS3RemovesTheObjectWhenItsTimeRunsOut(t *testing.T) {
	needPostgresTools(t)
	ctx, pool, dbURL := backupRunPool(t)
	isolateTempDir(t)
	bucket, cfg := newFakeS3(t)
	run, cancel := context.WithCancel(ctx)
	defer cancel()
	bucket.onRead = cancel
	if _, err := RunS3(run, pool, dbURL, runTestKey, cfg, Retention{Keep: 1}); err == nil {
		t.Fatal("the run succeeded")
	}
	if got := bucket.names(); len(got) != 0 {
		t.Fatalf("bucket still holds %v", got)
	}
}
