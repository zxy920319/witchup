import type {CommandError} from './commands.ts';

// Order defines the primary reason when several checks fail on one ticket.
export const reasons = ["REVIEW_REQUIRED","MERGE_CONFIRMATION_REQUIRED","ACTIVE_EXECUTION","CHILD_CLOSURE_REQUIRED","DEPENDENCY_NOT_DONE","RESULT_MISSING","CONTEXT_STALE","CHECKSUM_MISMATCH","NO_EFFECTIVE_LEAVES","SOURCE_REFERENCE_MISSING","CONTEXT_TOO_LARGE","DEPENDENCY_CYCLE","INVALID_SCOPE","VALIDATION_FAILED"] as const;
export type Reason = typeof reasons[number];
export type Blocker = {ticket_id:string;reason:Reason};
export const messages:Record<Reason,[string,string]>={
  REVIEW_REQUIRED:["Result rejected or integration revoked","Review the current result and restore valid evidence"],
  MERGE_CONFIRMATION_REQUIRED:["Required integration is missing","Verify the result commit on its required target branch"],
  ACTIVE_EXECUTION:["Execution still active","Finish or stop the active execution"],
  CHILD_CLOSURE_REQUIRED:["Intermediate parent lacks a valid closure","Review its children and accept their current results"],
  DEPENDENCY_NOT_DONE:["Child or dependency is incomplete","Finish outstanding work and check dependency status"],
  RESULT_MISSING:["Accepted completion, closure or snapshot is missing","Recover the referenced evidence or submit a new result"],
  CONTEXT_STALE:["Task or accepted dependency changed","Compare the accepted snapshot and revalidate changed requirements"],
  CHECKSUM_MISMATCH:["Evidence integrity check failed","Recover the original verified evidence"],
  NO_EFFECTIVE_LEAVES:["No effective children","Check cancelled and archived branches"],
  SOURCE_REFERENCE_MISSING:["A source reference is missing","Restore the referenced source or update the task requirements"],
  CONTEXT_TOO_LARGE:["Context exceeds the snapshot limit","Reduce the linked context size and refresh the snapshot"],
  DEPENDENCY_CYCLE:["Circular dependency detected","Remove the circular link and refresh the preview"],
  INVALID_SCOPE:["Archived or incompatible scope","Check project membership and restore required archived items"],
  VALIDATION_FAILED:["The task context could not be validated","Check the ticket definition, publications and repository settings"],
};

export function reasonFor(error:CommandError):Reason {
  switch(error.message){
    case 'CAPABILITY_UNAVAILABLE':
    case 'NOT_FOUND': return 'RESULT_MISSING';
    case 'ARCHIVED': return 'INVALID_SCOPE';
    default: return reasons.find(code=>code===error.message)??'VALIDATION_FAILED';
  }
}

export function primaryBlockers(all:Blocker[]):Blocker[]{
  const selected=new Map<string,Blocker>();
  for(const item of all){
    const previous=selected.get(item.ticket_id);
    if(!previous||reasons.indexOf(item.reason)<reasons.indexOf(previous.reason))selected.set(item.ticket_id,item);
  }
  return [...selected.values()];
}
