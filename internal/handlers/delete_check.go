package handlers

import (
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
)

// deleteCheck is the answer of the two delete previews. The dialog shows Reason
// before the operator confirms, instead of after the undo window has run out.
type deleteCheck struct {
	Deletable bool   `json:"deletable"`
	Reason    string `json:"reason,omitempty"`
	// Vehicles lists what a person's deletion takes along (cascade).
	Vehicles []deleteCheckVehicle `json:"vehicles,omitempty"`
}

type deleteCheckVehicle struct {
	Label        string `json:"label"`
	LicensePlate string `json:"license_plate"`
}

// errDeleteCheckDone rolls the preview transaction back after a deletion that
// would have succeeded.
var errDeleteCheckDone = errors.New("delete check: roll back")

// VehicleDeleteCheck reports whether DELETE /api/vehicles/{id} would succeed. It
// takes the same locks, runs the same guards and the same DELETE, then rolls
// everything back: nothing is removed and nothing is written to the audit log.
func (h *Handler) VehicleDeleteCheck(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		serverError(w, r, "could not check vehicle deletion", err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	if !lockFinancialSource(w, r, tx, "vehicle", id, 0) {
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
	err := pgx.BeginFunc(r.Context(), h.Pool, func(tx pgx.Tx) error {
		rows, e := tx.Query(r.Context(),
			`SELECT label, license_plate FROM vehicles WHERE person_id=$1 ORDER BY archived, label, id`, id)
		if e != nil {
			return e
		}
		if out.Vehicles, e = pgx.CollectRows(rows, pgx.RowToStructByPos[deleteCheckVehicle]); e != nil {
			return e
		}
		if openLoans, e = h.deletePersonTx(r, tx, id); e != nil {
			return e
		}
		return errDeleteCheckDone
	})
	switch {
	case errors.Is(err, errDeleteCheckDone):
		out.Deletable = true
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusNotFound, "person not found")
		return
	default:
		msg, blocked := personDeleteBlock(err, openLoans)
		if !blocked {
			serverError(w, r, "could not check person deletion", err)
			return
		}
		out.Reason = msg
	}
	writeJSON(w, http.StatusOK, out)
}
