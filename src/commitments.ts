/**
 * Project: Rewind Bitcoin
 * Website: https://rewindbitcoin.com
 *
 * Author: Jose-Luis Landabaso
 * Email: landabaso@gmail.com
 *
 * Contact Email: hello@rewindbitcoin.com
 *
 * License: MIT License
 *
 * Copyright (c) 2025 Jose-Luis Landabaso, Rewind Bitcoin
 */

import * as bitcoin from "bitcoinjs-lib";
import * as fs from "fs";
import * as path from "path";
import Database from "better-sqlite3";
import { createLogger } from "./logger";
import { getDb } from "./db";
import { getTransactionHex, getTxOutspends } from "./blockchain";

// Create logger for this module
const logger = createLogger("Commitments");

// Cache for addresses database connections
const addressesDbConnections: Record<string, Database.Database> = {};

// Rewind2 unified on-chain backup wire format (version 1):
// Header: "REW"(3) | version=1(1) = 4 bytes
// Plaintext: vaultMode(1) + emergencyOutputType(1) + lockBlocks(2) +
//   ephemeralMasterFingerprint(4) + ephemeralOriginParentFingerprint(4) +
//   ephemeralOriginPubKey(33) + ephemeralOriginChainCode(32) +
//   emergencyOutputData(20|32) + triggerSignature(64) + rescueSignature(64)
//   = 225 bytes (P2WPKH/P2PKH/P2SH) or 237 bytes (P2TR/P2WSH)
// Auth tag (XChaCha20-Poly1305): 16 bytes
// Total payload: 245 bytes or 257 bytes.
const REWIND2_BACKUP_HEADER = Buffer.from([0x52, 0x45, 0x57, 0x01]); // "REW\x01"
const VALID_REWIND2_BACKUP_PAYLOAD_BYTES = new Set([245, 257]);
const DEFAULT_ONCHAIN_LOOKUP_RETRY_DELAYS_MS = [0, 1000, 2000];

export type CommitmentKind = "rewind1" | "rewind2";

export interface CommitmentVerificationResult {
  isValid: boolean;
  txid?: string;
  kind?: CommitmentKind;
  statusCode?: 403 | 503;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isP2WPKHScript(script: Uint8Array): boolean {
  return script.length === 22 && script[0] === 0x00 && script[1] === 0x14;
}

/**
 * Extracts and reassembles the Rewind2 `REW\x01` OP_RETURN payload from a
 * backup transaction (both single-output and multi-chunk <=80B records).
 *
 * Returns null if the transaction does not strictly consist of zero-value
 * OP_RETURN outputs forming a valid-length `REW\x01` payload.
 */
export function extractRewind2BackupPayload(
  backupTx: bitcoin.Transaction,
): Buffer | null {
  if (backupTx.outs.length === 0) return null;

  const chunks: Uint8Array[] = [];
  for (const out of backupTx.outs) {
    if (out.value !== 0n || out.script[0] !== bitcoin.opcodes.OP_RETURN) {
      return null;
    }
    let data: Uint8Array[] | undefined;
    try {
      data = bitcoin.payments.embed({ output: out.script }).data;
    } catch {
      return null;
    }
    if (!data || data.length === 0) return null;
    for (const chunk of data) {
      chunks.push(chunk);
    }
  }

  const firstChunk = chunks[0];
  if (
    !firstChunk ||
    firstChunk.length < REWIND2_BACKUP_HEADER.length ||
    !Buffer.from(
      firstChunk.subarray(0, REWIND2_BACKUP_HEADER.length),
    ).equals(REWIND2_BACKUP_HEADER)
  ) {
    return null;
  }

  const payload = Buffer.concat(chunks);
  if (!VALID_REWIND2_BACKUP_PAYLOAD_BYTES.has(payload.length)) {
    return null;
  }

  return payload;
}

/**
 * Validates that `backupTx` is a structurally valid Rewind2 on-chain backup
 * transaction spending a P2WPKH backup output (vout >= 1) of `vaultTx`.
 */
export function isValidRewind2BackupTx(
  backupTx: bitcoin.Transaction,
  vaultTx: bitcoin.Transaction,
  vaultTxid: string,
): boolean {
  if (vaultTx.version !== 2 && vaultTx.version !== 3) return false;
  if (vaultTx.outs.length < 2) return false;
  const vaultOutput = vaultTx.outs[0];
  if (!vaultOutput || !isP2WPKHScript(vaultOutput.script)) return false;

  if (backupTx.version !== vaultTx.version) return false;
  if (backupTx.ins.length !== 1) return false;

  const backupInput = backupTx.ins[0];
  if (!backupInput) return false;

  const prevTxid = Buffer.from(backupInput.hash).reverse().toString("hex");
  if (prevTxid !== vaultTxid) return false;

  const backupVout = backupInput.index;
  if (backupVout < 1 || backupVout >= vaultTx.outs.length) return false;

  const spentVaultOutput = vaultTx.outs[backupVout];
  if (!spentVaultOutput || !isP2WPKHScript(spentVaultOutput.script)) {
    return false;
  }

  return extractRewind2BackupPayload(backupTx) !== null;
}

function checkRewind1AuthorizedAddress(
  tx: bitcoin.Transaction,
  networkId: string,
  dbFolder: string,
): boolean {
  const network =
    networkId === "bitcoin"
      ? bitcoin.networks.bitcoin
      : networkId === "testnet"
        ? bitcoin.networks.testnet
        : bitcoin.networks.regtest; // Use regtest for both regtest and tape

  const candidateAddresses = tx.outs
    .map((out) => {
      try {
        return bitcoin.address.fromOutputScript(out.script, network);
      } catch {
        return null;
      }
    })
    .filter((addr): addr is string => addr !== null);

  if (candidateAddresses.length === 0) return false;

  // In production, the 'tape' network (which is actually a regtest-based net)
  // uses 'regtest' as the authorized-addresses DB name.
  const addressDbPath = path.join(
    dbFolder,
    `${networkId === "tape" ? "regtest" : networkId}.sqlite`,
  );

  if (!fs.existsSync(addressDbPath)) {
    return false;
  }

  const addressDb = initAddressesDb(networkId, addressDbPath);
  const placeholders = candidateAddresses.map(() => "?").join(",");
  const query = `SELECT COUNT(*) AS count FROM addresses WHERE address IN (${placeholders})`;

  const result = addressDb.prepare(query).get(...candidateAddresses) as
    | { count: number }
    | undefined;

  return Boolean(result && result.count > 0);
}

async function findOnChainRewind2BackupViaOutspends(
  vaultTx: bitcoin.Transaction,
  vaultTxid: string,
  networkId: string,
): Promise<boolean> {
  const outspends = await getTxOutspends(vaultTxid, networkId);
  if (!outspends) return false;

  for (let vout = 1; vout < vaultTx.outs.length; vout++) {
    const vaultOut = vaultTx.outs[vout];
    const outspend = outspends[vout];
    if (
      !vaultOut ||
      !isP2WPKHScript(vaultOut.script) ||
      !outspend?.spent ||
      !outspend.txid
    ) {
      continue;
    }

    const spendingTxHex = await getTransactionHex(outspend.txid, networkId);
    if (!spendingTxHex) continue;

    try {
      const spendingTx = bitcoin.Transaction.fromHex(spendingTxHex);
      if (isValidRewind2BackupTx(spendingTx, vaultTx, vaultTxid)) {
        return true;
      }
    } catch {
      // Ignore unparseable/unrelated spending tx and continue checking
    }
  }

  return false;
}

async function verifyRewind2CommitmentOnChain({
  vaultTx,
  vaultTxid,
  backupTxHex,
  networkId,
  triggerTxCount,
  retryDelaysMs = DEFAULT_ONCHAIN_LOOKUP_RETRY_DELAYS_MS,
}: {
  vaultTx: bitcoin.Transaction;
  vaultTxid: string;
  backupTxHex?: string;
  networkId: string;
  triggerTxCount?: number;
  retryDelaysMs?: number[];
}): Promise<CommitmentVerificationResult> {
  if (triggerTxCount !== undefined && triggerTxCount !== 1) {
    return {
      isValid: false,
      statusCode: 403,
      error:
        "Rewind2 vault registration must include exactly one trigger transaction",
    };
  }

  if (
    (vaultTx.version !== 2 && vaultTx.version !== 3) ||
    vaultTx.outs.length < 2 ||
    !vaultTx.outs[0] ||
    !isP2WPKHScript(vaultTx.outs[0].script)
  ) {
    return {
      isValid: false,
      statusCode: 403,
      error:
        "No authorized service address or valid Rewind2 vault structure found in commitment transaction",
    };
  }

  let expectedBackupTxid: string | undefined;
  if (backupTxHex !== undefined) {
    let parsedBackupTx: bitcoin.Transaction;
    try {
      parsedBackupTx = bitcoin.Transaction.fromHex(backupTxHex);
    } catch {
      return {
        isValid: false,
        statusCode: 403,
        error: "Invalid Rewind2 backup transaction hex in commitment",
      };
    }

    if (!isValidRewind2BackupTx(parsedBackupTx, vaultTx, vaultTxid)) {
      return {
        isValid: false,
        statusCode: 403,
        error: "Invalid Rewind2 backup transaction for commitment",
      };
    }
    expectedBackupTxid = parsedBackupTx.getId();
  }

  const delays = retryDelaysMs.length > 0 ? retryDelaysMs : [0];
  let hadExplorerError = false;

  for (let attempt = 0; attempt < delays.length; attempt++) {
    const delayMs = delays[attempt] ?? 0;
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    try {
      if (expectedBackupTxid) {
        const onChainBackupHex = await getTransactionHex(
          expectedBackupTxid,
          networkId,
        );
        if (onChainBackupHex) {
          const onChainBackupTx = bitcoin.Transaction.fromHex(onChainBackupHex);
          if (
            onChainBackupTx.getId() === expectedBackupTxid &&
            isValidRewind2BackupTx(onChainBackupTx, vaultTx, vaultTxid)
          ) {
            logger.info(
              `Verified Rewind2 commitment ${vaultTxid} via on-chain backup ${expectedBackupTxid} on ${networkId}`,
            );
            return { isValid: true, txid: vaultTxid, kind: "rewind2" };
          }
        }
      }

      // Fall back to outspends discovery (handles vaults registered without
      // backupTxHex, or replaced backup txs).
      const foundViaOutspends = await findOnChainRewind2BackupViaOutspends(
        vaultTx,
        vaultTxid,
        networkId,
      );
      if (foundViaOutspends) {
        logger.info(
          `Verified Rewind2 commitment ${vaultTxid} via Esplora outspends on ${networkId}`,
        );
        return { isValid: true, txid: vaultTxid, kind: "rewind2" };
      }
      hadExplorerError = false;
    } catch (error) {
      hadExplorerError = true;
      logger.warn(
        `Explorer error while verifying Rewind2 commitment ${vaultTxid} on ${networkId} (attempt ${attempt + 1}/${delays.length}):`,
        error,
      );
    }
  }

  if (hadExplorerError) {
    return {
      isValid: false,
      statusCode: 503,
      error:
        "Blockchain explorer temporarily unavailable while verifying Rewind2 commitment",
    };
  }

  return {
    isValid: false,
    statusCode: 403,
    error:
      "No authorized service address or on-chain Rewind2 backup found for commitment transaction",
  };
}

/**
 * Verify that a commitment transaction is authorized:
 * - Not already used for a different vault
 * - Either pays an authorized Rewind1 service address (legacy `{networkId}.sqlite`),
 *   OR is a Rewind2 vault transaction with a valid on-chain `REW\x01` backup transaction.
 */
export async function verifyCommitmentAuthorization(
  commitment: string,
  networkId: string,
  dbFolder: string,
  vaultId: string,
  options?: {
    backupTx?: string;
    triggerTxCount?: number;
    retryDelaysMs?: number[];
  },
): Promise<CommitmentVerificationResult> {
  try {
    // Parse the commitment transaction
    const tx = bitcoin.Transaction.fromHex(commitment);
    const txid = tx.getId();

    // Check if this commitment has already been used
    const db = getDb(networkId);
    const existingCommitment = db
      .prepare("SELECT vaultId FROM commitments WHERE txid = ?")
      .get(txid) as { vaultId: string } | undefined;

    if (existingCommitment) {
      if (existingCommitment.vaultId === vaultId) {
        logger.warn(
          `Commitment ${txid} already registered for this vault ${vaultId}`,
        );
        return { isValid: true, txid }; // Allow reuse for same vault
      } else {
        logger.warn(
          `Commitment ${txid} already used for a different vault: ${existingCommitment.vaultId}`,
        );
        return {
          isValid: false,
          statusCode: 403,
          error: "Commitment already used for a different vault",
        };
      }
    }

    // 1. Legacy Rewind1 path: check authorized service addresses database
    if (checkRewind1AuthorizedAddress(tx, networkId, dbFolder)) {
      logger.info(
        `Verified Rewind1 commitment ${txid} via authorized service address on ${networkId}`,
      );
      return { isValid: true, txid, kind: "rewind1" };
    }

    // 2. Rewind2 path: verify on-chain REW\x01 backup transaction spending vaultTx
    return await verifyRewind2CommitmentOnChain({
      vaultTx: tx,
      vaultTxid: txid,
      networkId,
      ...(options?.backupTx !== undefined
        ? { backupTxHex: options.backupTx }
        : {}),
      ...(options?.triggerTxCount !== undefined
        ? { triggerTxCount: options.triggerTxCount }
        : {}),
      ...(options?.retryDelaysMs !== undefined
        ? { retryDelaysMs: options.retryDelaysMs }
        : {}),
    });
  } catch (error) {
    logger.error(`Error verifying commitment:`, error);
    return {
      isValid: false,
      statusCode: 403,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Initialize a connection to the addresses database
 */
function initAddressesDb(networkId: string, dbPath: string) {
  if (addressesDbConnections[networkId]) {
    return addressesDbConnections[networkId];
  }

  // Open the database
  const db = new Database(dbPath, { readonly: true });

  // Check if the addresses table exists
  const tableExists = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='addresses'",
    )
    .get();

  if (!tableExists) {
    db.close();
    throw new Error(
      `Addresses table does not exist in database: ${dbPath}. This database is managed by another process and should contain the addresses table.`,
    );
  }

  // Cache the connection
  addressesDbConnections[networkId] = db;

  return db;
}

export function getAddressesDb(networkId: string) {
  if (!addressesDbConnections[networkId]) {
    throw new Error(
      `Addresses database for network ${networkId} not initialized`,
    );
  }
  return addressesDbConnections[networkId];
}

/**
 * Close addresses database connection for a network if it exists
 * @param networkId The network ID
 */
export function closeAddressesDb(networkId: string): void {
  if (addressesDbConnections[networkId]) {
    addressesDbConnections[networkId].close();
    delete addressesDbConnections[networkId];
    logger.info(`Addresses database for ${networkId} closed successfully`);
  }
}
