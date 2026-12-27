package main

import (
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"go.yaml.in/yaml/v4"
)

type composeLogging struct {
	Driver  string            `yaml:"driver"`
	Options map[string]string `yaml:"options"`
}

// composeSpec contains the Compose settings that must agree in both deployments.
type composeSpec struct {
	Configs map[string]struct {
		Content string `yaml:"content"`
	} `yaml:"configs"`
	Services struct {
		DB struct {
			Build struct {
				Dockerfile string `yaml:"dockerfile"`
			} `yaml:"build"`
			Environment map[string]string `yaml:"environment"`
			Image       string            `yaml:"image"`
			Logging     composeLogging    `yaml:"logging"`
			Volumes     []string          `yaml:"volumes"`
		} `yaml:"db"`
		// Pointer so an entirely MISSING services.app is nil (not a zero-value that
		// would falsely compare equal to another missing one) — the test then fails.
		App *struct {
			StopGracePeriod string            `yaml:"stop_grace_period"`
			Environment     map[string]string `yaml:"environment"`
			Logging         composeLogging    `yaml:"logging"`
			Volumes         []string          `yaml:"volumes"`
		} `yaml:"app"`
	} `yaml:"services"`
}

func TestComposeRoleAndDrainSettings(t *testing.T) {
	base := decodeCompose(t, "../../docker-compose.yml")
	for _, path := range []string{"../../docker-compose.yml", "../../docker-compose.ghcr.yml"} {
		spec := decodeCompose(t, path)
		app := spec.Services.App
		if app == nil || app.StopGracePeriod != "60s" || app.Environment["PARKRR_REQUIRE_RESTRICTED_DB_ROLE"] != "true" {
			t.Fatalf("%s: request-role guard and complete shutdown budget required", path)
		}
		if _, ok := app.Environment["PARKRR_DB_BOOTSTRAP_PASSWORD"]; ok {
			t.Fatalf("%s: cluster bootstrap credential exposed to app", path)
		}
		if spec.Services.DB.Environment["POSTGRES_USER"] != "postgres" || app.Environment["PARKRR_DB_OWNER_USER"] != "parkrr_owner" {
			t.Fatalf("%s: separate bootstrap and migration roles required", path)
		}
		init := spec.Configs["parkrr-db-roles"].Content
		if init == "" || init != base.Configs["parkrr-db-roles"].Content {
			t.Fatalf("%s: PostgreSQL role initialization differs", path)
		}
	}
}

// TestGHCRComposeParity guards against docker-compose.ghcr.yml drifting from the base
// docker-compose.yml. The GHCR file is a full standalone (needed for the single-file
// Portainer paste), so its app service must carry the SAME environment (keys AND
// values) and the same volumes — otherwise a GHCR deployment silently runs without the
// backups, S3 or SMTP that its .env configured (finding H-11: it had fallen behind
// exactly this way). Comparing the decoded maps catches a drifted VALUE too, not just a
// missing key.
func TestGHCRComposeParity(t *testing.T) {
	base := decodeCompose(t, "../../docker-compose.yml").Services.App
	ghcr := decodeCompose(t, "../../docker-compose.ghcr.yml").Services.App
	if base == nil {
		t.Fatal("docker-compose.yml has no services.app")
	}
	if ghcr == nil {
		t.Fatal("docker-compose.ghcr.yml has no services.app")
	}
	if len(base.Environment) == 0 || len(base.Volumes) == 0 {
		t.Fatal("base Compose app must decode nonempty environment and volumes")
	}

	if !reflect.DeepEqual(base.Environment, ghcr.Environment) {
		t.Errorf("app environment drifted between the compose files.\nbase: %v\nghcr: %v\n"+
			"keep docker-compose.ghcr.yml in sync with docker-compose.yml (finding H-11).",
			base.Environment, ghcr.Environment)
	}
	if !reflect.DeepEqual(base.Volumes, ghcr.Volumes) {
		t.Errorf("app volumes drifted: base=%v ghcr=%v (the /backups mount must match).",
			base.Volumes, ghcr.Volumes)
	}
}

// TestComposePassesEverySettingOn finds a documented setting that never reaches the app:
// Compose hands over only the variables it names, so PARKRR_ADMIN_PASSWORD_FORCE in .env,
// the way back in for a locked-out admin, did nothing.
func TestComposePassesEverySettingOn(t *testing.T) {
	source, err := os.ReadFile("../../internal/config/config.go")
	if err != nil {
		t.Fatal(err)
	}
	env := decodeCompose(t, "../../docker-compose.yml").Services.App.Environment
	names := regexp.MustCompile(`"(PARKRR_[A-Z0-9_]+)"`).FindAllStringSubmatch(string(source), -1)
	if len(names) < 40 {
		t.Fatalf("found only %d settings in config.go", len(names))
	}
	for _, m := range names {
		if _, ok := env[m[1]]; !ok {
			t.Errorf("docker-compose.yml does not pass %s to the app", m[1])
		}
	}
}

// Without a limit the container log grows until the disk is full.
func TestComposeLimitsContainerLogs(t *testing.T) {
	for _, path := range []string{"../../docker-compose.yml", "../../docker-compose.ghcr.yml"} {
		spec := decodeCompose(t, path)
		for name, l := range map[string]composeLogging{"db": spec.Services.DB.Logging, "app": spec.Services.App.Logging} {
			if l.Driver != "json-file" || l.Options["max-size"] == "" || l.Options["max-file"] == "" {
				t.Errorf("%s: %s has no log limit: %+v", path, name, l)
			}
		}
	}
}

func TestPostgreSQLComposeParity(t *testing.T) {
	base := decodeCompose(t, "../../docker-compose.yml").Services.DB
	ghcr := decodeCompose(t, "../../docker-compose.ghcr.yml").Services.DB
	recipe, err := os.ReadFile("../../Dockerfile.postgres")
	if err != nil {
		t.Fatal(err)
	}
	if base.Build.Dockerfile != "Dockerfile.postgres" || !strings.Contains(string(recipe), "FROM postgres:18-alpine@sha256:") ||
		!strings.Contains(ghcr.Image, "${PARKRR_DB_TAG:-db18-latest}") {
		t.Errorf("local and published Compose databases must use the patched PostgreSQL 18 recipe: base=%q ghcr=%q", base.Image, ghcr.Image)
	}
	wantMounts := []string{"parkrr-db-data:/var/lib/postgresql"}
	if !reflect.DeepEqual(base.Volumes, wantMounts) || !reflect.DeepEqual(ghcr.Volumes, wantMounts) {
		t.Errorf("both Compose files must mount %v: base=%v ghcr=%v", wantMounts, base.Volumes, ghcr.Volumes)
	}
}

func decodeCompose(t *testing.T, path string) composeSpec {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var f composeSpec
	if err := yaml.Unmarshal(b, &f); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return f
}
