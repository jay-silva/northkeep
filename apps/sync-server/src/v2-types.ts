/**
 * ADR 0103 v2 encrypted op-log + Shared Brain storage contracts.
 * Server sees ciphertext, opaque 64-hex ids, epochs, and seq numbers only (Invariant #2).
 */

export interface V2Status {
  account_id: string;
  latest_seq: number;
  compacted_before_seq: number;
  latest_snapshot_id: string;
  genesis_snapshot_id: string;
  migration_epoch: number;
  migrated_from_v1_version: number | null;
  cap_bytes: number;
}

export interface V2OpInput {
  op_id: string;
  scope_id: string;
  epoch: number;
  device_id: string;
  device_seq: number;
  envelope_json: string;
}

export interface V2OpRecord {
  target_id: string;
  server_seq: number;
  op_id: string;
  scope_id: string;
  epoch: number;
  device_id: string;
  device_seq: number;
  envelope_json: string;
  created_at: string;
}

export interface V2SnapshotMeta {
  snapshot_id: string;
  target_id: string;
  snapshot_seq: number;
  epoch: number;
  is_genesis: boolean;
  sha256: string;
  size_bytes: number;
  parts: number;
  state: 'open' | 'committed' | 'pruned';
  created_at: string;
}

export interface SharedBrainMeta {
  brain_id: string;
  scope_id: string;
  owner_token_hash: string;
  owner_signing_pk: string;
  min_active_epoch: number;
  compacted_before_seq: number;
  latest_seq: number;
  latest_snapshot_id: string | null;
}

export interface SharedBrainMember {
  brain_id: string;
  member_id: string;
  member_token_hash: string;
  member_signing_pk: string;
  member_kx_pk: string;
  role: 'owner' | 'member';
  added_epoch: number;
}

export interface SharedBrainPairing {
  brain_id: string;
  pairing_id: string;
  initiator_signing_pk: string;
  initiator_kx_pk: string;
  peer_member_id: string | null;
  peer_signing_pk: string | null;
  peer_kx_pk: string | null;
  peer_token_hash: string | null;
  wrapped_scope_key: string | null;
}

export interface SharedBrainControlOp {
  brain_id: string;
  seq: number;
  epoch: number;
  op_id: string;
  envelope_json: string;
  created_at: string;
}
