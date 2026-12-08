# Filesystem network compatibility V1

## Evidence and scope

Reproduced on a real Mac SMB share: original MCP write_file(overwrite=false) uses a same-directory temporary file followed by fs.link, which returns ENOTSUP. Native macOS renamex_np(RENAME_EXCL) also returned ENOTSUP for a new target. The original Desktop get_audit_log(write_file) returned zero entries because HTTP primitives bypassed the legacy MCP audit wrapper and the Desktop filtered after truncation.

## Commit contract

All text write/edit/append and file copy use a staged, synced, read-back SHA-256-verified commit. Default overwrite=false retains atomic no-clobber hard-link publication. Only an explicit unsupported-operation error permits the optional weaker strategy, and only when allow_non_atomic_create=true. That strategy uses server/filesystem-enforced exclusive open ("wx"), copies staged bytes to the newly owned handle, syncs, closes and verifies by reading back. It never checks existence then unconditionally writes. It explicitly returns atomicVisibility=false: a reader can observe partial content while it is created. If strict atomic publication is needed, leave the option false; unsupported filesystems reject the operation. Overwrite=true uses same-directory rename; this does not promise server-crash durability, cache coherence, or preservation of every filesystem ACL/extended attribute.

Cooperative per-file directory locks are acquired exclusively, including across hosts accessing the same directory. Lock names use a normalized case-folded basename digest, so case aliases conservatively conflict. File operations cannot modify internal recovery locks through the ordinary filesystem path guard. Locks are not stolen by timeout. Parent and staging identities are rechecked before commit and cleanup; if mutation fails after a potential side effect the lock and any available stage are retained. Operator must reconcile the target, verify no active writer and remove the exact recovery artifacts before retry. No automatic replay of uncertain mutations. External processes and recursive operations on ancestor directories are not governed by these per-file locks; not a distributed transaction service. Directory recursive copy/delete can partially complete; errors explicitly state that limit. Multi-file batch validates before changes and reports partial commit, not all-or-nothing. Same-process workspace arbitration is retained through file verification. There is no cross-device CAS guarantee against arbitrary non-OWL writers.

## Authorization and mount identity

ALLOWED_DIRECTORIES remains the trust boundary. The optional, administrator-owned Runtime environment OWL_FILESYSTEM_SHARE_BINDINGS is an array of {root,resource,subpath}. root must exactly equal an existing configured allowed root; resource is an exact normalized smb://server/share or nfs://server/export identity (not a password, account or cryptographic server ID); subpath is relative to that resource. No automatic grant or DNS alias equivalence. The mapping is intentionally operator configured, not inferred from an arbitrary path supplied by an agent.

Example shape (replace with explicitly approved scope):
```json
[{"root":"/Volumes/example/team","resource":"smb://server.example/share","subpath":"team"}]
```
macOS resolves the current mount table and chooses the unique matching share or the original matching root. Missing/unmounted or ambiguous shares fail closed; a local stub under /Volumes is not treated as a mounted volume. A moved mount can be resolved without granting another share. Linux reads mountinfo for supported SMB/NFS export mounts, excluding subdirectory bind mounts; actual NFS acceptance is still outstanding. Windows uses the explicitly bound UNC resource and subtree, independent of drive-letter remapping; normal UNC still requires an allowed root. This is OS resource identity, not a cryptographic remote server proof. Symlink and resolved mount authorization checks remain mandatory. Root symlinks retain existing authorized-root semantics. TOCTOU under malicious external filesystem mutation is not fully eliminated by Node pathname APIs.

## Observability

Routed fs.* operations append a privacy-minimized start and terminal audit record with operation ID, hashed owner/request IDs, phase, status, classification, verification and commit strategy. The local audit file is synced for these entries. An unavailable audit prevents starting an operation; an unavailable terminal receipt requires reconciliation. An explicit AUDIT_LOG_ENABLED=false still disables audit by operator choice. No content, raw paths, arguments or credentials in new file-operation audit entries. Tool alias filters are normalized before truncation. Partial read_many returns individual errors and an error audit record. Transport validation before the routed action boundary remains a separate diagnostic layer.

## Acceptance

scripts/verify-filesystem-compatibility.ts starts a real isolated Runtime HTTP server. Default: local and fault-injection regression, no real NAS. Set OWL_FS_QA_PARENT, OWL_FS_QA_SHARE, OWL_FS_QA_MOUNT to exercise actual authorized share; optional OWL_FS_QA_DESKTOP_ROOT uses actual Desktop MCP SDK transport. Only generated QA directories are written/deleted. On Mac the logical mount name is intentionally absent and resolves to the actual mounted share, not a live unmount/remount experiment. Network interruption is fault injection after an actual commit, not a real unplug event. The script is registered in Linux and Windows CI. Further acceptance: real Windows mapped + UNC test, physically separate interrupted network mount test, NFS, production cutover when no other tasks active. Do not claim full distributed or production verification based on this candidate.
