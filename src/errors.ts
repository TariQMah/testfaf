import * as Data from "effect/Data";

export class WorkspaceNotFound extends Data.TaggedError("WorkspaceNotFound")<{
  readonly workspaceId: string;
}> {}

export class RevisionNotFound extends Data.TaggedError("RevisionNotFound")<{
  readonly workspaceId: string;
  readonly revisionId: string;
}> {}

export class InvalidInputError extends Data.TaggedError("InvalidInputError")<{
  readonly message: string;
}> {}

export class InvalidPathError extends Data.TaggedError("InvalidPathError")<{
  readonly path: string;
  readonly reason: string;
}> {}

export class PatchApplyError extends Data.TaggedError("PatchApplyError")<{
  readonly message: string;
  readonly stderr: string;
}> {}

export class SnapshotStoreError extends Data.TaggedError("SnapshotStoreError")<{
  readonly operation: string;
  readonly message: string;
}> {}

export class SandboxError extends Data.TaggedError("SandboxError")<{
  readonly isolation: string;
  readonly message: string;
}> {}
