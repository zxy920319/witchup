package board

import (
	"errors"
	"github.com/zxy920319/witchup/internal/core/executioncontext"
)

type ClosureReason string

const (
	reasonReviewRequired            ClosureReason = "REVIEW_REQUIRED"
	reasonMergeConfirmationRequired ClosureReason = "MERGE_CONFIRMATION_REQUIRED"
	reasonActiveExecution           ClosureReason = "ACTIVE_EXECUTION"
	reasonChildClosureRequired      ClosureReason = "CHILD_CLOSURE_REQUIRED"
	reasonDependencyNotDone         ClosureReason = "DEPENDENCY_NOT_DONE"
	reasonResultMissing             ClosureReason = "RESULT_MISSING"
	reasonContextStale              ClosureReason = "CONTEXT_STALE"
	reasonChecksumMismatch          ClosureReason = "CHECKSUM_MISMATCH"
	reasonNoEffectiveLeaves         ClosureReason = "NO_EFFECTIVE_LEAVES"
	reasonSourceReferenceMissing    ClosureReason = "SOURCE_REFERENCE_MISSING"
	reasonContextTooLarge           ClosureReason = "CONTEXT_TOO_LARGE"
	reasonDependencyCycle           ClosureReason = "DEPENDENCY_CYCLE"
	reasonInvalidScope              ClosureReason = "INVALID_SCOPE"
	reasonValidationFailed          ClosureReason = "VALIDATION_FAILED"
)

var closureMessages = map[ClosureReason][2]string{
	reasonReviewRequired:            {"Result rejected or integration revoked", "Review the current result and restore valid evidence"},
	reasonMergeConfirmationRequired: {"Required integration is missing", "Verify the result commit on its required target branch"},
	reasonActiveExecution:           {"Execution still active", "Finish or stop the active execution"},
	reasonChildClosureRequired:      {"Intermediate parent lacks a valid closure", "Review its children and accept their current results"},
	reasonDependencyNotDone:         {"Child or dependency is incomplete", "Finish outstanding work and check dependency status"},
	reasonResultMissing:             {"Accepted completion, closure or snapshot is missing", "Recover the referenced evidence or submit a new result"},
	reasonContextStale:              {"Task or accepted dependency changed", "Compare the accepted snapshot and revalidate changed requirements"},
	reasonChecksumMismatch:          {"Evidence integrity check failed", "Recover the original verified evidence"},
	reasonNoEffectiveLeaves:         {"No effective children", "Check cancelled and archived branches"},
	reasonSourceReferenceMissing:    {"A source reference is missing", "Restore the referenced source or update the task requirements"},
	reasonContextTooLarge:           {"Context exceeds the snapshot limit", "Reduce the linked context size and refresh the snapshot"},
	reasonDependencyCycle:           {"Circular dependency detected", "Remove the circular link and refresh the preview"},
	reasonInvalidScope:              {"Archived or incompatible scope", "Check project membership and restore required archived items"},
	reasonValidationFailed:          {"The task context could not be validated", "Check the ticket definition, publications and repository settings"},
}

func closureReason(err error) ClosureReason {
	switch {
	case errors.Is(err, executioncontext.ErrNotFound):
		return reasonResultMissing
	case errors.Is(err, executioncontext.ErrChecksum):
		return reasonChecksumMismatch
	case errors.Is(err, executioncontext.ErrTooLarge):
		return reasonContextTooLarge
	case errors.Is(err, executioncontext.ErrStale):
		return reasonContextStale
	case errors.Is(err, ErrDependencyNotDone):
		return reasonDependencyNotDone
	case errors.Is(err, ErrInvalidScope):
		return reasonInvalidScope
	default:
		return reasonValidationFailed
	}
}

func (v *ClosurePreview) block(t Ticket, reason ClosureReason) {
	message := closureMessages[reason]
	v.Blockers = append(v.Blockers, t.ID)
	v.Diagnostics = append(v.Diagnostics, ClosureBlocker{t.ID, t.Key, t.State, reason, message[0], message[1]})
}
