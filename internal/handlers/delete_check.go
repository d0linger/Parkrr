package handlers

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

// deleteCheck is the answer of the two delete previews. The dialog shows Reason
// before the operator confirms, instead of after the undo window has run out.
type deleteCheck struct {
	Deletable bool   `json:"deletable"`
	Reason    string `json:"reason,omitempty"`
	// Vehicles lists what a person's deletion takes along (cascade). The person
	// preview always sends a list, an empty one included: the browser returns it as
	// expect_vehicle_ids, and "none" must be checked like any other set. A missing
	// field would let a vehicle added in between go along unseen. The vehicle
	// preview has no list and sends null.
	Vehicles []deleteCheckVehicle `json:"vehicles"`
}

// deleteCheckVehicle carries the id so that the browser can send the confirmed
// set back with the DELETE (expect_vehicle_ids).
type deleteCheckVehicle struct {
	ID           int64  `json:"id"`
	Label        string `json:"label"`
	LicensePlate string `json:"license_plate"`
}

// vehicleDeleteOwnerChanged answers a vehicle deletion that was confirmed under
// another owner's name.
const vehicleDeleteOwnerChanged = "Das Gefährt gehört inzwischen einer anderen Person. Bitte neu laden und erneut prüfen."

// vehicleOwnerChanged reports whether the vehicle's owner differs from the one
// the operator saw. The caller holds the row lock (lockFinancialSource).
func vehicleOwnerChanged(ctx context.Context, tx pgx.Tx, id int64, expect *int64) (bool, error) {
	if expect == nil {
		return false, nil
	}
	var owner int64
	if err := tx.QueryRow(ctx, `SELECT person_id FROM vehicles WHERE id=$1`, id).Scan(&owner); err != nil {
		return false, err
	}
	return owner != *expect, nil
}

// deleteCheckTimeout bounds a whole preview, transaction included. A preview
// holds the row locks of a deletion; it must not hold them longer than the
// operator is willing to wait for the answer (the browser gives up after the
// same time and aborts the request).
const deleteCheckTimeout = 4 * time.Second

// deleteCheckCleanup bounds the rollback after a preview whose deadline has passed.
const deleteCheckCleanup = 2 * time.Second

// errDeleteCheckDone rolls the preview transaction back after a deletion that
// would have succeeded.
var errDeleteCheckDone = errors.New("delete check: roll back")

// VehicleDeleteCheck reports whether DELETE /api/vehicles/{id} would succeed. It
// takes the same locks, runs the same guards and the same DELETE, then rolls
// everything back: nothing is removed and nothing is written to the audit log.
//
// Both previews are POST although they change nothing: they take the locks of a
// deletion, and that work belongs behind the same CSRF proof as the DELETE.
func (h *Handler) VehicleDeleteCheck(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	var in struct {
		ExpectPersonID *int64 `json:"expect_person_id"`
	}
	if err := decodeJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), deleteCheckTimeout)
	defer cancel()
	r = r.WithContext(ctx)
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		serverError(w, r, "could not check vehicle deletion", err)
		return
	}
	// Roll back even when the deadline has already passed, but not without a limit
	// of its own: if the database does not answer, pgx drops the connection.
	defer func() {
		cleanup, done := context.WithTimeout(context.WithoutCancel(r.Context()), deleteCheckCleanup)
		defer done()
		_ = tx.Rollback(cleanup)
	}()
	if !lockFinancialSource(w, r, tx, "vehicle", id, 0) {
		return
	}
	changed, err := vehicleOwnerChanged(r.Context(), tx, id, in.ExpectPersonID)
	if err != nil {
		serverError(w, r, "could not check vehicle deletion", err)
		return
	}
	if changed {
		writeJSON(w, http.StatusOK, deleteCheck{Reason: vehicleDeleteOwnerChanged})
		return
	}
	reason, err := h.vehicleDeletionBlock(r.Context(), tx, id)
	if err != nil {
		serverError(w, r, "could not check vehicle deletion", err)
		return
	}
	if reason == "" {
		// Foreign keys (invoice lines, handover protocols) only speak up on the DELETE.
		if _, err := tx.Exec(r.Context(), `DELETE FROM vehicles WHERE id=$1`, id); err != nil {
			if !isForeignKeyViolation(err) {
				serverError(w, r, "could not check vehicle deletion", err)
				return
			}
			reason = vehicleDeleteProtectedRefs
		}
	}
	writeJSON(w, http.StatusOK, deleteCheck{Deletable: reason == "", Reason: reason})
}

// PersonDeleteCheck reports whether DELETE /api/persons/{id} would succeed and
// which vehicles go with the person. It runs deletePersonTx and rolls it back.
func (h *Handler) PersonDeleteCheck(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	out := deleteCheck{Vehicles: []deleteCheckVehicle{}}
	var openLoans string
	ctx, cancel := context.WithTimeout(r.Context(), deleteCheckTimeout)
	defer cancel()
	r = r.WithContext(ctx)
	err := h.retryTx(r.Context(), func(tx pgx.Tx) error {
		// deletePersonTx fills the list under its own locks, so it describes the
		// state the trial deletion ran against.
		var e error
		if openLoans, e = h.deletePersonTx(r, tx, id, nil, &out.Vehicles); e != nil {
			return e
		}
		return errDeleteCheckDone
	})
	if out.Vehicles == nil {
		out.Vehicles = []deleteCheckVehicle{} // refused before the list was read
	}
	switch {
	case errors.Is(err, errDeleteCheckDone):
		out.Deletable = true
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusNotFound, "person not found")
		return
	default:
		msg, blocked := personDeleteBlock(err, openLoans)
		if !blocked {
			if writeBusy(w, err) {
				return
			}
			serverError(w, r, "could not check person deletion", err)
			return
		}
		out.Reason = msg
	}
	writeJSON(w, http.StatusOK, out)
}
