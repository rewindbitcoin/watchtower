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

import { Express, Request, Response } from "express";
import { getDb, isDbInitialized } from "./db";
import { createLogger } from "./logger";
import { verifyCommitmentAuthorization } from "./commitments";
import { NotificationData } from "./notifications";

// Create logger for this module
const logger = createLogger("Routes");

const TXID_REGEX = /^[0-9a-f]{64}$/i;
const HEX_REGEX = /^[0-9a-f]+$/i;
const MAX_VAULTS_PER_REQUEST = 200;
const MAX_TRIGGER_TXIDS_PER_VAULT = 200;
const MAX_DEVICES_PER_VAULT = 20;
const MAX_PUSH_TOKEN_LENGTH = 512;
const MAX_WALLET_UUID_LENGTH = 256;
const MAX_WALLET_NAME_LENGTH = 256;
const MAX_WATCHTOWER_ID_LENGTH = 512;
const MAX_VAULT_ID_LENGTH = 256;
const MAX_LOCALE_LENGTH = 32;
const MAX_COMMITMENT_HEX_LENGTH = 200_000;
const MAX_BACKUP_TX_HEX_LENGTH = 20_000;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= maxLength
  );
}

function getRequestBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
}

function getNetworkIdParam(req: Request): string {
  const raw = req.params.networkId;
  return typeof raw === "string" && raw.length > 0 ? raw : "bitcoin";
}

class RouteError extends Error {
  statusCode: number;
  errorTitle: string;

  constructor(statusCode: number, errorTitle: string, message?: string) {
    super(message || errorTitle);
    this.statusCode = statusCode;
    this.errorTitle = errorTitle;
  }
}

interface ValidatedVaultInput {
  vaultId: string;
  vaultNumber: number;
  triggerTxIds: string[];
  commitment?: string;
  backupTx?: string;
  commitmentTxid?: string;
}

function isValidTxid(value: unknown): value is string {
  return typeof value === "string" && TXID_REGEX.test(value);
}

export interface RegisterRoutesOptions {
  commitmentRetryDelaysMs?: number[];
  maxDevicesPerVault?: number;
}

export function registerRoutes(
  app: Express,
  dbFolder: string,
  requireCommitments = false,
  options?: RegisterRoutesOptions,
) {
  /**
   * POST /watchtower/register and /:networkId/watchtower/register
   * Registers vaults and associates them with a push token.
   */
  app.post(
    ["/watchtower/register", "/:networkId/watchtower/register"],
    async (req: Request, res: Response): Promise<void> => {
      // Default to bitcoin if no networkId is provided in the path
      const networkId = getNetworkIdParam(req);
      const body = getRequestBody(req);
      const {
        pushToken,
        vaults,
        walletUUID,
        walletName,
        watchtowerId, // Client-provided unique ID for the watchtower instance
        locale: rawLocale = "en",
      } = body;
      const locale =
        typeof rawLocale === "string" &&
        rawLocale.length > 0 &&
        rawLocale.length <= MAX_LOCALE_LENGTH
          ? rawLocale
          : "en";
      try {
        // Validate network parameter
        if (!["bitcoin", "testnet", "tape", "regtest"].includes(networkId)) {
          res.status(400).json({
            error:
              "Invalid networkId. Must be 'bitcoin', 'testnet', 'tape', or 'regtest'",
          });
          return;
        }

        if (!isDbInitialized(networkId)) {
          res.status(503).json({
            error: `Network '${networkId}' is not enabled on this watchtower`,
          });
          return;
        }

        if (
          !isNonEmptyString(pushToken, MAX_PUSH_TOKEN_LENGTH) ||
          !Array.isArray(vaults) ||
          vaults.length > MAX_VAULTS_PER_REQUEST ||
          !isNonEmptyString(walletUUID, MAX_WALLET_UUID_LENGTH) ||
          !isNonEmptyString(walletName, MAX_WALLET_NAME_LENGTH) ||
          !isNonEmptyString(watchtowerId, MAX_WATCHTOWER_ID_LENGTH)
        ) {
          res.status(400).json({
            error:
              "Invalid input data. pushToken, vaults array, walletUUID, walletName, and watchtowerId are required",
          });
          return;
        }

        const db = getDb(networkId);

        try {
          // 1. Validate request payload upfront
          const validatedVaults: ValidatedVaultInput[] = [];
          for (const rawVault of vaults) {
            if (!rawVault || typeof rawVault !== "object") {
              throw new RouteError(
                400,
                "Invalid vault data. vaultId, vaultNumber, and triggerTxIds array are required",
              );
            }

            const { vaultId, triggerTxIds, commitment, backupTx, vaultNumber } =
              rawVault as Record<string, unknown>;

            if (
              !isNonEmptyString(vaultId, MAX_VAULT_ID_LENGTH) ||
              !Array.isArray(triggerTxIds) ||
              triggerTxIds.length === 0 ||
              triggerTxIds.length > MAX_TRIGGER_TXIDS_PER_VAULT ||
              !triggerTxIds.every(isValidTxid)
            ) {
              logger.error(
                `Invalid vault data for ${networkId} network: missing or malformed vaultId/triggerTxIds`,
                { vaultId, triggerTxIds },
              );
              throw new RouteError(
                400,
                "Invalid vault data. vaultId, vaultNumber, and non-empty triggerTxIds array of valid txids are required",
              );
            }

            // Validate vaultNumber is a non-negative integer
            if (
              typeof vaultNumber !== "number" ||
              !Number.isInteger(vaultNumber) ||
              vaultNumber < 0
            ) {
              logger.error(
                `Invalid vaultNumber for ${networkId} network: ${String(vaultNumber)}`,
                { vaultId },
              );
              throw new RouteError(
                400,
                "Invalid vaultNumber. Must be a non-negative integer",
              );
            }

            if (
              backupTx !== undefined &&
              (!isNonEmptyString(backupTx, MAX_BACKUP_TX_HEX_LENGTH) ||
                backupTx.length % 2 !== 0 ||
                !HEX_REGEX.test(backupTx))
            ) {
              throw new RouteError(
                400,
                "Invalid vault data. backupTx must be a valid hex string when provided",
              );
            }

            if (
              commitment !== undefined &&
              (!isNonEmptyString(commitment, MAX_COMMITMENT_HEX_LENGTH) ||
                commitment.length % 2 !== 0 ||
                !HEX_REGEX.test(commitment))
            ) {
              throw new RouteError(
                400,
                "Invalid vault data. commitment must be a valid hex string when provided",
              );
            }

            if (requireCommitments) {
              if (typeof commitment !== "string" || commitment.length === 0) {
                logger.error(
                  `Missing commitment for vault ${vaultId} on ${networkId} network`,
                );
                throw new RouteError(
                  403,
                  "Invalid commitment",
                  "A commitment transaction is required for vault registration",
                );
              }
            }

            const normalizedTriggerTxIds = Array.from(
              new Set(triggerTxIds.map((txid) => txid.toLowerCase())),
            );

            validatedVaults.push({
              vaultId,
              vaultNumber,
              triggerTxIds: normalizedTriggerTxIds,
              ...(typeof commitment === "string" ? { commitment } : {}),
              ...(typeof backupTx === "string" ? { backupTx } : {}),
            });
          }

          // 2. Verify commitments asynchronously BEFORE opening the synchronous SQLite transaction
          if (requireCommitments) {
            const batchCommitments = new Map<string, string>();
            for (const vault of validatedVaults) {
              const verificationResult = await verifyCommitmentAuthorization(
                vault.commitment!,
                networkId,
                dbFolder,
                vault.vaultId,
                {
                  triggerTxCount: vault.triggerTxIds.length,
                  ...(vault.backupTx !== undefined
                    ? { backupTx: vault.backupTx }
                    : {}),
                  ...(options?.commitmentRetryDelaysMs !== undefined
                    ? { retryDelaysMs: options.commitmentRetryDelaysMs }
                    : {}),
                },
              );

              if (!verificationResult.isValid || !verificationResult.txid) {
                const statusCode = verificationResult.statusCode ?? 403;
                throw new RouteError(
                  statusCode,
                  statusCode === 503
                    ? "Service unavailable"
                    : "Invalid commitment",
                  verificationResult.error ||
                    "Unknown error while verifying the commitment",
                );
              }

              const commitmentTxid = verificationResult.txid;
              const existingInBatch = batchCommitments.get(commitmentTxid);
              if (existingInBatch && existingInBatch !== vault.vaultId) {
                throw new RouteError(
                  403,
                  "Invalid commitment",
                  "Commitment already used for a different vault",
                );
              }
              batchCommitments.set(commitmentTxid, vault.vaultId);
              vault.commitmentTxid = commitmentTxid;

              logger.info(
                `Valid ${verificationResult.kind ?? "existing"} commitment ${commitmentTxid} verified for vault ${vault.vaultId} on ${networkId} network`,
              );
            }
          }

          // 3. Persist atomically inside better-sqlite3 transaction
          db.transaction(() => {
            for (const vault of validatedVaults) {
              const { vaultId, triggerTxIds, vaultNumber, commitmentTxid } =
                vault;

              if (requireCommitments) {
                if (!commitmentTxid) {
                  throw new RouteError(
                    500,
                    "Internal server error",
                    "Missing verified commitmentTxid",
                  );
                }

                // Re-check inside transaction to avoid TOCTOU races between concurrent requests
                const existingCommitment = db
                  .prepare("SELECT vaultId FROM commitments WHERE txid = ?")
                  .get(commitmentTxid) as { vaultId: string } | undefined;

                if (
                  existingCommitment &&
                  existingCommitment.vaultId !== vaultId
                ) {
                  throw new RouteError(
                    403,
                    "Invalid commitment",
                    "Commitment already used for a different vault",
                  );
                }

                db.prepare(
                  "INSERT OR IGNORE INTO commitments (txid, vaultId) VALUES (?, ?)",
                ).run(commitmentTxid, vaultId);
              }

              // Check if this vault has already been notified and transaction is irreversible
              const existingNotification = db
                .prepare(
                  `SELECT n.attemptCount 
                 FROM notifications n
                 JOIN vault_txids vt ON n.vaultId = vt.vaultId
                 WHERE n.vaultId = ? AND n.attemptCount > 0 AND vt.status = 'irreversible' 
                 LIMIT 1`,
                )
                .get(vaultId);

              if (existingNotification) {
                logger.warn(
                  `Vault ${vaultId} on ${networkId} network is spent and irreversible`,
                  {
                    pushToken,
                    walletUUID,
                    walletName,
                    vaultNumber,
                    watchtowerId,
                    locale,
                  },
                );
              }

              // Cap distinct pushTokens per vaultId to prevent device-multiplication spam
              const maxDevicesPerVault =
                options?.maxDevicesPerVault ?? MAX_DEVICES_PER_VAULT;
              const alreadyRegisteredForDevice = db
                .prepare(
                  "SELECT 1 FROM notifications WHERE pushToken = ? AND vaultId = ?",
                )
                .get(pushToken, vaultId);
              if (!alreadyRegisteredForDevice) {
                const deviceCount = db
                  .prepare(
                    "SELECT COUNT(*) AS count FROM notifications WHERE vaultId = ?",
                  )
                  .get(vaultId) as { count: number } | undefined;
                if (deviceCount && deviceCount.count >= maxDevicesPerVault) {
                  throw new RouteError(
                    429,
                    "Too many devices",
                    `Maximum number of registered devices (${maxDevicesPerVault}) reached for vault`,
                  );
                }
              }

              // Insert notification entry and check if it was actually inserted
              const result = db
                .prepare(
                  `INSERT OR IGNORE INTO notifications (pushToken, vaultId, walletUUID, walletName, vaultNumber, watchtowerId, locale) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  pushToken,
                  vaultId,
                  walletUUID,
                  walletName,
                  vaultNumber,
                  watchtowerId,
                  locale,
                );

              // If changes === 0, the entry already existed, so skip processing txids
              if (result.changes > 0) {
                logger.info(
                  `New device registered for vault ${vaultId} on ${networkId} network`,
                  {
                    pushToken,
                    walletUUID,
                    walletName,
                    vaultNumber,
                    watchtowerId,
                  },
                );

                // Process each transaction ID only if this is a new notification
                const storedCommitmentTxid = requireCommitments
                  ? (commitmentTxid ??
                    (
                      db
                        .prepare(
                          "SELECT txid FROM commitments WHERE vaultId = ?",
                        )
                        .get(vaultId) as { txid: string } | undefined
                    )?.txid ??
                    null)
                  : null;

                const insertTxStmt = db.prepare(
                  "INSERT OR IGNORE INTO vault_txids (txid, vaultId, status, commitmentTxid) VALUES (?, ?, 'unchecked', ?)",
                );

                for (const txid of triggerTxIds) {
                  insertTxStmt.run(txid, vaultId, storedCommitmentTxid);
                }

                logger.info(
                  `Registered vault ${vaultId} with ${triggerTxIds.length} trigger transactions on ${networkId} network`,
                  { walletUUID, walletName, vaultNumber, watchtowerId, locale },
                );
              } else {
                logger.info(
                  `Notification for vault ${vaultId} and push token ${pushToken} already exists on ${networkId} network, skipping txid processing`,
                  { walletUUID, walletName, vaultNumber, watchtowerId },
                );
              }
            }
          })();

          logger.info(
            `Successfully registered ${validatedVaults.length} vaults for wallet "${walletName}" (ID: ${walletUUID}) on ${networkId} network`,
            { requestId: req.requestId },
          );
          res.sendStatus(200);
        } catch (error) {
          logger.error(`Registration failed on ${networkId} network`, {
            error: error instanceof Error ? error.message : String(error),
            walletUUID,
            walletName,
            watchtowerId,
            requestId: req.requestId,
          });

          if (error instanceof RouteError) {
            if (error.statusCode === 400) {
              res.status(400).json({ error: error.message });
              return;
            }
            res.status(error.statusCode).json({
              error: error.errorTitle,
              message: error.message,
            });
            return;
          }

          throw error;
        }
        return;
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger.error(`Error in watchtower/register for ${networkId} network:`, {
          error: errorMessage,
          stack: err instanceof Error ? err.stack : undefined,
          walletUUID,
          walletName,
          watchtowerId,
          pushToken,
          requestId: req.requestId,
        });
        res.status(500).json({ error: "Internal server error" });
        return;
      }
    },
  );

  /**
   * POST /watchtower/ack and /:networkId/watchtower/ack
   * Acknowledges receipt of a notification for a specific vault.
   */
  app.post(
    ["/watchtower/ack", "/:networkId/watchtower/ack"],
    async (req: Request, res: Response): Promise<void> => {
      // Default to bitcoin if no networkId is provided in the path
      const networkId = getNetworkIdParam(req);
      const { pushToken, vaultId } = getRequestBody(req);

      try {
        // Validate network parameter
        if (!["bitcoin", "testnet", "tape", "regtest"].includes(networkId)) {
          res.status(400).json({
            error:
              "Invalid networkId. Must be 'bitcoin', 'testnet', 'tape', or 'regtest'",
          });
          return;
        }

        if (!isDbInitialized(networkId)) {
          res.status(503).json({
            error: `Network '${networkId}' is not enabled on this watchtower`,
          });
          return;
        }

        if (
          !isNonEmptyString(pushToken, MAX_PUSH_TOKEN_LENGTH) ||
          !isNonEmptyString(vaultId, MAX_VAULT_ID_LENGTH)
        ) {
          res.status(400).json({
            error: "Invalid input data. pushToken and vaultId are required",
          });
          return;
        }

        const db = getDb(networkId);

        // Update the notification to mark it as acknowledged
        const result = db
          .prepare(
            `UPDATE notifications 
           SET acknowledged = 1 
           WHERE pushToken = ? AND vaultId = ?`,
          )
          .run(pushToken, vaultId);

        if (result.changes === 0) {
          logger.warn(
            `Acknowledgment received for unknown notification: ${vaultId} from ${pushToken}`,
          );
          res.status(404).json({
            error: "Notification not found",
            message:
              "No matching notification found for the provided pushToken and vaultId",
          });
          return;
        }

        logger.info(
          `Notification acknowledged for vault ${vaultId} by device ${pushToken}`,
        );
        res.sendStatus(200);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger.error(`Error in watchtower/ack for ${networkId} network:`, {
          error: errorMessage,
          stack: err instanceof Error ? err.stack : undefined,
          vaultId,
          pushToken,
          requestId: req.requestId,
        });
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  /**
   * POST /watchtower/notifications and /:networkId/watchtower/notifications
   * Retrieves unacknowledged notifications for a specific push token.
   */
  app.post(
    ["/watchtower/notifications", "/:networkId/watchtower/notifications"],
    async (req: Request, res: Response): Promise<void> => {
      // Default to bitcoin if no networkId is provided in the path
      const networkId = getNetworkIdParam(req);
      const { pushToken } = getRequestBody(req);

      try {
        // Validate network parameter
        if (!["bitcoin", "testnet", "tape", "regtest"].includes(networkId)) {
          res.status(400).json({
            error:
              "Invalid networkId. Must be 'bitcoin', 'testnet', 'tape', or 'regtest'",
          });
          return;
        }

        if (!isDbInitialized(networkId)) {
          res.status(503).json({
            error: `Network '${networkId}' is not enabled on this watchtower`,
          });
          return;
        }

        if (!isNonEmptyString(pushToken, MAX_PUSH_TOKEN_LENGTH)) {
          res.status(400).json({
            error:
              "Invalid input data. pushToken is required in the request body",
          });
          return;
        }

        const db = getDb(networkId);

        // Get all unacknowledged notifications for this push token
        const queriedNotifications = db
          .prepare(
            `
          SELECT n.vaultId, n.walletUUID, n.walletName, n.vaultNumber, n.watchtowerId,
                 vt.txid, n.attemptCount, n.firstAttemptAt as firstDetectedAt
          FROM notifications n
          JOIN vault_txids vt ON n.vaultId = vt.vaultId
          WHERE n.pushToken = ? 
            AND n.acknowledged = 0
            AND (vt.status = 'reversible' OR vt.status = 'irreversible')
            AND n.attemptCount > 0
          `,
          )
          .all(pushToken) as Array<NotificationData>;

        // Add network ID to each notification
        const notifications = queriedNotifications.map((notification) => ({
          vaultId: notification.vaultId,
          walletUUID: notification.walletUUID,
          walletName: notification.walletName,
          vaultNumber: notification.vaultNumber,
          watchtowerId: notification.watchtowerId,
          txid: notification.txid,
          attemptCount: notification.attemptCount,
          firstDetectedAt: notification.firstDetectedAt,
          networkId,
        }));

        logger.info(
          `Retrieved ${notifications.length} unacknowledged notifications for device ${pushToken} on ${networkId} network`,
        );

        res.status(200).json({ notifications });
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger.error(
          `Error in watchtower/notifications for ${networkId} network:`,
          {
            error: errorMessage,
            stack: err instanceof Error ? err.stack : undefined,
            pushToken,
            requestId: req.requestId,
          },
        );
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  /**
   * GET /generate_204
   * Health check endpoint that returns HTTP 204 No Content.
   */
  app.get("/generate_204", (_req: Request, res: Response) => {
    res.status(204).send();
  });
}
