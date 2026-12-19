# overlap-cases.json

Shared table for the one overlap rule of a spot write: the server's
`footprintsOverlap` (used by `footprintOccupied`, `internal/handlers/hall_overlap.go`).
The Go test `TestOverlapCasesFixture` (`internal/handlers/hall_overlap_test.go`)
and the node test of `serverOverlap` in `web/static/js/geometry.js` both read it.

Format: an array of `{"name", "a": {x, y, w, h, rot}, "b": {x, y, w, h, rot}, "overlap": bool}`.

Each rectangle is a spot geometry exactly as stored in `spots.geometry`:

- `x`, `y`: the top-left corner of the UNROTATED box, in meters (plan
  coordinates, y grows downward).
- `w`: the box's extent along x, `h` its extent along y, both before rotation.
- `rot`: degrees, turning the box about its CENTER `(x + w/2, y + h/2)`.
  Corner `(px, py)` maps to `(cx + dx·cos r − dy·sin r, cy + dx·sin r + dy·cos r)`
  with `dx = px − cx`, `dy = py − cy` (clockwise on screen, since y grows downward).
  A rectangle turned by 90° therefore covers `x + w/2 ± h/2` horizontally.

Overlap is the separating-axis test over the edge normals of both rectangles:
they overlap unless on some axis `maxA − minB <= 0.01·|n|` or `maxB − minA <= 0.01·|n|`
(`|n|` the length of the unnormalized edge normal, i.e. the edge length), so
touching or reaching up to 1 cm into each other is no overlap. The test is
symmetric; check both orders.

The expected values were computed by running the Go predicate, not by hand.
The review pair (`x -1.46` / `0.59`, both 90°) reaches exactly 1 cm into each
other; floating-point error puts it just past the tolerance, so a port must use
the same operations (corners via cos/sin of `rot·π/180`, projections as dot
products, the comparison against `0.01·|n|`) to agree.
