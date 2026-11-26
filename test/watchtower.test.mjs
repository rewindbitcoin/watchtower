import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import Database from "better-sqlite3";
import * as bitcoin from "bitcoinjs-lib";

import { initDb, closeDb, getDb } from "../dist/db.js";
import { registerRoutes } from "../dist/routes.js";
import {
  extractRewind2BackupPayload,
  isValidRewind2BackupTx,
  closeAddressesDb,
} from "../dist/commitments.js";
import { setRegtestApiUrl } from "../dist/blockchain.js";
import { monitorTransactions, resetBlockTxidsCache } from "../dist/monitor.js";
import { setPushNotificationSender } from "../dist/notifications.js";

function p2wpkhScript(seedByte) {
  return Buffer.concat([
    Buffer.from([0x00, 0x14]),
    Buffer.alloc(20, seedByte),
  ]);
}

function buildVaultTx({
  version = 3,
  seed = 1,
  extraOutputs = [],
} = {}) {
  const tx = new bitcoin.Transaction();
  tx.version = version;
  tx.addInput(Buffer.alloc(32, seed), 0, 0xfffffffd);
  tx.addOutput(p2wpkhScript(seed + 10), 100_000n); // vout 0: vault
  tx.addOutput(p2wpkhScript(seed + 20), 500n); // vout 1: backup
  tx.addOutput(p2wpkhScript(seed + 30), 20_000n); // vout 2: reserve
  for (const out of extraOutputs) {
    tx.addOutput(out.script, BigInt(out.value));
  }
  return tx;
}

function buildRewind2BackupTx({
  vaultTx,
  vout = 1,
  version = vaultTx.version,
  payloadLength = 245,
  maxChunkBytes = 257,
  magic = Buffer.from([0x52, 0x45, 0x57, 0x01]),
  addNonOpReturnOutput = false,
} = {}) {
  const tx = new bitcoin.Transaction();
  tx.version = version;
  tx.addInput(vaultTx.getHash(), vout, 0xfffffffd);

  const payload = Buffer.alloc(payloadLength, 0xab);
  magic.copy(payload, 0);

  for (let offset = 0; offset < payload.length; offset += maxChunkBytes) {
    const chunk = payload.subarray(
      offset,
      Math.min(offset + maxChunkBytes, payload.length),
    );
    const embed = bitcoin.payments.embed({ data: [chunk] });
    tx.addOutput(embed.output, 0n);
  }

  if (addNonOpReturnOutput) {
    tx.addOutput(p2wpkhScript(0x99), 546n);
  }

  return tx;
}

function buildTriggerTx({ vaultTx, version = vaultTx.version, seed = 77 } = {}) {
  const tx = new bitcoin.Transaction();
  tx.version = version;
  tx.addInput(vaultTx.getHash(), 0, 0xfffffffd);
  tx.addOutput(
    Buffer.concat([Buffer.from([0x00, 0x20]), Buffer.alloc(32, seed)]),
    99_500n,
  );
  // P2A anchor output (51 02 4e 73)
  tx.addOutput(Buffer.from("51024e73", "hex"), version === 3 ? 0n : 241n);
  return tx;
}

function createMockEsplora() {
  const state = {
    height: 100,
    blocks: new Map(), // height -> { hash, txids }
    mempool: new Set(),
    txs: new Map(), // txid -> { tx, status }
    outspends: new Map(), // txid -> Array<{ spent, txid?, vin?, status? }>
    status404OnMissing: true,
    forceError: false,
  };

  for (let h = 90; h <= 100; h++) {
    const hash = h.toString(16).padStart(64, "0");
    state.blocks.set(h, { hash, txids: [] });
  }

  function addTx(tx, { confirmed = false, blockHeight } = {}) {
    const txid = tx.getId();
    const status = confirmed
      ? {
          confirmed: true,
          block_height: blockHeight,
          block_hash: blockHeight.toString(16).padStart(64, "0"),
          block_time: 1_700_000_000 + blockHeight * 600,
        }
      : { confirmed: false };
    state.txs.set(txid, { tx, status });
    if (!state.outspends.has(txid)) {
      state.outspends.set(
        txid,
        tx.outs.map(() => ({ spent: false })),
      );
    }

    // Record outspend on parent if parent is known
    for (let vin = 0; vin < tx.ins.length; vin++) {
      const inp = tx.ins[vin];
      const prevTxid = Buffer.from(inp.hash).reverse().toString("hex");
      const parentOutspends = state.outspends.get(prevTxid);
      if (parentOutspends && parentOutspends[inp.index]) {
        parentOutspends[inp.index] = {
          spent: true,
          txid,
          vin,
          status,
        };
      }
    }

    if (confirmed) {
      state.mempool.delete(txid);
      const blk = state.blocks.get(blockHeight) ?? {
        hash: blockHeight.toString(16).padStart(64, "0"),
        txids: [],
      };
      if (!blk.txids.includes(txid)) blk.txids.push(txid);
      state.blocks.set(blockHeight, blk);
      if (blockHeight > state.height) state.height = blockHeight;
    } else {
      state.mempool.add(txid);
    }
    return txid;
  }

  function evictFromMempool(txid) {
    state.mempool.delete(txid);
    state.txs.delete(txid);
  }

  const server = http.createServer((req, res) => {
    if (state.forceError) {
      res.writeHead(500);
      res.end("Mock Esplora failure");
      return;
    }

    const url = req.url || "";
    if (url === "/blocks/tip/height") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(String(state.height));
      return;
    }
    if (url === "/mempool/txids") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(Array.from(state.mempool)));
      return;
    }

    let match = url.match(/^\/block-height\/(\d+)$/);
    if (match) {
      const h = Number(match[1]);
      const blk = state.blocks.get(h);
      if (!blk) {
        res.writeHead(404);
        res.end("Block not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(blk.hash);
      return;
    }

    match = url.match(/^\/block\/([0-9a-f]{64})\/txids$/);
    if (match) {
      const hash = match[1];
      const blk = Array.from(state.blocks.values()).find((b) => b.hash === hash);
      if (!blk) {
        res.writeHead(404);
        res.end("Block not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(blk.txids));
      return;
    }

    match = url.match(/^\/tx\/([0-9a-f]{64})\/status$/);
    if (match) {
      const entry = state.txs.get(match[1]);
      if (!entry) {
        if (state.status404OnMissing) {
          res.writeHead(404);
          res.end("Transaction not found");
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ confirmed: false }));
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(entry.status));
      return;
    }

    match = url.match(/^\/tx\/([0-9a-f]{64})\/hex$/);
    if (match) {
      const entry = state.txs.get(match[1]);
      if (!entry) {
        res.writeHead(404);
        res.end("Transaction not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(entry.tx.toHex());
      return;
    }

    match = url.match(/^\/tx\/([0-9a-f]{64})\/outspends$/);
    if (match) {
      const sp = state.outspends.get(match[1]);
      if (!sp) {
        res.writeHead(404);
        res.end("Transaction not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(sp));
      return;
    }

    match = url.match(/^\/tx\/([0-9a-f]{64})$/);
    if (match) {
      const entry = state.txs.get(match[1]);
      if (!entry) {
        res.writeHead(404);
        res.end("Transaction not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          txid: entry.tx.getId(),
          version: entry.tx.version,
          vin: entry.tx.ins.map((inp) => ({
            txid: Buffer.from(inp.hash).reverse().toString("hex"),
            vout: inp.index,
          })),
          vout: entry.tx.outs.map((out) => ({
            scriptpubkey: Buffer.from(out.script).toString("hex"),
            value: Number(out.value),
          })),
          status: entry.status,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  return { server, state, addTx, evictFromMempool };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close(resolve);
  });
}

test("Rewind2 backup payload and transaction structural validation", () => {
  const v3Vault = buildVaultTx({ version: 3, seed: 1 });
  const v3SingleBackup = buildRewind2BackupTx({
    vaultTx: v3Vault,
    payloadLength: 245,
    maxChunkBytes: 245,
  });
  assert.equal(extractRewind2BackupPayload(v3SingleBackup)?.length, 245);
  assert.equal(isValidRewind2BackupTx(v3SingleBackup, v3Vault, v3Vault.getId()), true);

  // Ledger 4-chunk <=80B OP_RETURN backup (80 + 80 + 80 + 5 = 245B)
  const v3LedgerBackup = buildRewind2BackupTx({
    vaultTx: v3Vault,
    payloadLength: 245,
    maxChunkBytes: 80,
  });
  assert.equal(v3LedgerBackup.outs.length, 4);
  assert.equal(extractRewind2BackupPayload(v3LedgerBackup)?.length, 245);
  assert.equal(isValidRewind2BackupTx(v3LedgerBackup, v3Vault, v3Vault.getId()), true);

  // v2 P2A_NON_TRUC with 32B emergency output (P2TR/P2WSH -> 257B payload)
  const v2Vault = buildVaultTx({ version: 2, seed: 2 });
  const v2Backup257 = buildRewind2BackupTx({
    vaultTx: v2Vault,
    payloadLength: 257,
    maxChunkBytes: 80,
  });
  assert.equal(v2Backup257.outs.length, 4);
  assert.equal(extractRewind2BackupPayload(v2Backup257)?.length, 257);
  assert.equal(isValidRewind2BackupTx(v2Backup257, v2Vault, v2Vault.getId()), true);

  // Reject invalid cases
  const badMagic = buildRewind2BackupTx({
    vaultTx: v3Vault,
    magic: Buffer.from([0x42, 0x41, 0x44, 0x01]),
  });
  assert.equal(isValidRewind2BackupTx(badMagic, v3Vault, v3Vault.getId()), false);

  const badVersion = buildRewind2BackupTx({
    vaultTx: v3Vault,
    magic: Buffer.from([0x52, 0x45, 0x57, 0x02]),
  });
  assert.equal(isValidRewind2BackupTx(badVersion, v3Vault, v3Vault.getId()), false);

  const badLength = buildRewind2BackupTx({
    vaultTx: v3Vault,
    payloadLength: 244,
  });
  assert.equal(isValidRewind2BackupTx(badLength, v3Vault, v3Vault.getId()), false);

  const spendingVout0 = buildRewind2BackupTx({ vaultTx: v3Vault, vout: 0 });
  assert.equal(isValidRewind2BackupTx(spendingVout0, v3Vault, v3Vault.getId()), false);

  const versionMismatch = buildRewind2BackupTx({ vaultTx: v3Vault, version: 2 });
  assert.equal(isValidRewind2BackupTx(versionMismatch, v3Vault, v3Vault.getId()), false);

  const withSpendableOut = buildRewind2BackupTx({
    vaultTx: v3Vault,
    addNonOpReturnOutput: true,
  });
  assert.equal(
    isValidRewind2BackupTx(withSpendableOut, v3Vault, v3Vault.getId()),
    false,
  );
});

test("Watchtower HTTP API + Rewind1/Rewind2 commitment verification + monitoring + notifications/ack lifecycle", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wt-rewind2-test-"));
  const esplora = createMockEsplora();
  let wtServer;
  try {
    const esploraUrl = await listen(esplora.server);
    setRegtestApiUrl(esploraUrl + "/"); // also tests trailing-slash normalization

    // Create Rewind1 authorized addresses DB for regtest
    const authAddr = bitcoin.address.fromOutputScript(
      p2wpkhScript(0xee),
      bitcoin.networks.regtest,
    );
    const addrDb = new Database(path.join(tmpDir, "regtest.sqlite"));
    addrDb.exec("CREATE TABLE addresses (address TEXT PRIMARY KEY)");
    addrDb.prepare("INSERT INTO addresses (address) VALUES (?)").run(authAddr);
    addrDb.close();

    initDb(path.join(tmpDir, "watchtower.regtest.sqlite"), "regtest");
    resetBlockTxidsCache();

    const sentPushes = [];
    setPushNotificationSender(async (payload) => {
      sentPushes.push(payload);
      return true;
    });

    const app = express();
    app.disable("x-powered-by");
    app.use(express.json({ limit: "1mb" }));
    const { requestIdMiddleware } = await import("../dist/middleware.js");
    app.use(requestIdMiddleware);
    registerRoutes(app, tmpDir, true, { commitmentRetryDelaysMs: [0] });
    wtServer = http.createServer(app);
    const wtBaseUrl = await listen(wtServer);

    // Health check + security headers / sanitized X-Request-ID
    const hc = await fetch(`${wtBaseUrl}/generate_204`, {
      headers: { "X-Request-ID": "bad header with spaces/slashes" },
    });
    assert.equal(hc.status, 204);
    assert.equal(hc.headers.get("x-powered-by"), null);
    assert.match(
      hc.headers.get("x-request-id") || "",
      /^[0-9a-f-]{36}$/i,
    );

    // Missing JSON body returns 400 (not 500 under Express 5)
    const emptyBodyRes = await fetch(`${wtBaseUrl}/regtest/watchtower/notifications`, {
      method: "POST",
    });
    assert.equal(emptyBodyRes.status, 400);

    // Oversized pushToken rejected with 400
    const hugeTokenRes = await fetch(`${wtBaseUrl}/regtest/watchtower/notifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pushToken: "x".repeat(600) }),
    });
    assert.equal(hugeTokenRes.status, 400);

    // Disabled network returns 503
    const disabledRes = await fetch(`${wtBaseUrl}/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[test]",
        walletUUID: "w1",
        walletName: "Test",
        watchtowerId: `${wtBaseUrl}/watchtower`,
        vaults: [],
      }),
    });
    assert.equal(disabledRes.status, 503);

    // 1. Rewind1 legacy registration (multiple triggerTxIds, authorized service address)
    const r1VaultTx = buildVaultTx({
      version: 2,
      seed: 11,
      extraOutputs: [{ script: p2wpkhScript(0xee), value: 1000 }],
    });
    const r1Trigger1 = buildTriggerTx({ vaultTx: r1VaultTx, version: 2, seed: 111 });
    const r1Trigger2 = buildTriggerTx({ vaultTx: r1VaultTx, version: 2, seed: 112 });
    const r1Res = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[r1-dev1]",
        walletUUID: "wallet-r1",
        walletName: "Legacy Wallet",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        locale: "en",
        vaults: [
          {
            vaultId: "vault-r1",
            vaultNumber: 1,
            triggerTxIds: [r1Trigger1.getId(), r1Trigger2.getId()],
            commitment: r1VaultTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(r1Res.status, 200);

    // 2. Rewind2 Hardware (4-chunk OP_RETURN v3) registration WITH backupTx
    const hwVaultTx = buildVaultTx({ version: 3, seed: 21 });
    const hwBackupTx = buildRewind2BackupTx({
      vaultTx: hwVaultTx,
      payloadLength: 245,
      maxChunkBytes: 80,
    });
    const hwTriggerTx = buildTriggerTx({ vaultTx: hwVaultTx, version: 3, seed: 221 });

    // Before broadcast to Esplora -> rejected with 403
    const unbroadcastRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[hw-dev1]",
        walletUUID: "wallet-hw",
        walletName: "Ledger Nano X",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        locale: "es",
        vaults: [
          {
            vaultId: "vault-hw-1",
            vaultNumber: 1,
            triggerTxIds: [hwTriggerTx.getId()],
            commitment: hwVaultTx.toHex(),
            backupTx: hwBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(unbroadcastRes.status, 403);

    // Broadcast vaultTx + backupTx into Esplora mempool (0 confs)
    esplora.addTx(hwVaultTx, { confirmed: false });
    esplora.addTx(hwBackupTx, { confirmed: false });

    // Esplora 500 error -> returns 503 (transient)
    esplora.state.forceError = true;
    const err503Res = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[hw-dev1]",
        walletUUID: "wallet-hw",
        walletName: "Ledger Nano X",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        locale: "es",
        vaults: [
          {
            vaultId: "vault-hw-1",
            vaultNumber: 1,
            triggerTxIds: [hwTriggerTx.getId()],
            commitment: hwVaultTx.toHex(),
            backupTx: hwBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(err503Res.status, 503);
    esplora.state.forceError = false;

    // Rewind2 with >1 triggerTxIds -> rejected with 403
    const multiTriggerR2 = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[hw-dev1]",
        walletUUID: "wallet-hw",
        walletName: "Ledger Nano X",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        vaults: [
          {
            vaultId: "vault-hw-1",
            vaultNumber: 1,
            triggerTxIds: [hwTriggerTx.getId(), r1Trigger1.getId()],
            commitment: hwVaultTx.toHex(),
            backupTx: hwBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(multiTriggerR2.status, 403);

    // Now valid Rewind2 HWW registration WITH backupTx -> 200 OK
    const hwRegRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[hw-dev1]",
        walletUUID: "wallet-hw",
        walletName: "Ledger Nano X",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        locale: "es-ES",
        vaults: [
          {
            vaultId: "vault-hw-1",
            vaultNumber: 1,
            triggerTxIds: [hwTriggerTx.getId()],
            commitment: hwVaultTx.toHex(),
            backupTx: hwBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(hwRegRes.status, 200);

    // Second device registering same vaultId -> 200 OK
    const hwRegDev2 = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[hw-dev2]",
        walletUUID: "wallet-hw",
        walletName: "Ledger Nano X",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        locale: "en-US",
        vaults: [
          {
            vaultId: "vault-hw-1",
            vaultNumber: 1,
            triggerTxIds: [hwTriggerTx.getId()],
            commitment: hwVaultTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(hwRegDev2.status, 200);

    // Reusing same commitment for a DIFFERENT vaultId -> 403
    const reuseRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[attacker]",
        walletUUID: "wallet-att",
        walletName: "Attacker",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        vaults: [
          {
            vaultId: "vault-different",
            vaultNumber: 1,
            triggerTxIds: [hwTriggerTx.getId()],
            commitment: hwVaultTx.toHex(),
            backupTx: hwBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(reuseRes.status, 403);

    // 3. Rewind2 Software vault registration WITHOUT backupTx (outspends auto-discovery)
    const swVaultTx = buildVaultTx({ version: 2, seed: 31 });
    const swBackupTx = buildRewind2BackupTx({
      vaultTx: swVaultTx,
      payloadLength: 257,
      maxChunkBytes: 257,
    });
    const swTriggerTx = buildTriggerTx({ vaultTx: swVaultTx, version: 2, seed: 231 });
    esplora.addTx(swVaultTx, { confirmed: true, blockHeight: 100 });
    esplora.addTx(swBackupTx, { confirmed: true, blockHeight: 100 });

    const swRegRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[sw-dev1]",
        walletUUID: "wallet-sw",
        walletName: "Software Wallet",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        locale: "en",
        vaults: [
          {
            vaultId: "vault-sw-1",
            vaultNumber: 1,
            triggerTxIds: [swTriggerTx.getId()],
            commitment: swVaultTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(swRegRes.status, 200);

    // 4. First monitoring cycle: triggers unseen, Esplora returns 404 for missing tx status
    // (must NOT throw TypeError on null txStatus!)
    esplora.state.status404OnMissing = true;
    await monitorTransactions("regtest");
    assert.equal(sentPushes.length, 0);
    const db = getDb("regtest");
    assert.equal(
      db.prepare("SELECT status FROM vault_txids WHERE txid = ?").get(hwTriggerTx.getId()).status,
      "unseen",
    );

    // 5. Trigger hwVaultTx enters mempool (v3 0-fee TRUC trigger)
    esplora.addTx(hwTriggerTx, { confirmed: false });
    await monitorTransactions("regtest");

    assert.equal(sentPushes.length, 2); // hw-dev1 (es) + hw-dev2 (en)
    const esPush = sentPushes.find((p) => p.to === "ExponentPushToken[hw-dev1]");
    const enPush = sentPushes.find((p) => p.to === "ExponentPushToken[hw-dev2]");
    assert.ok(esPush);
    assert.ok(enPush);
    assert.match(esPush.title, /Alerta de Seguridad/);
    assert.match(esPush.body, /Ledger Nano X/);
    assert.match(esPush.body, /#1/);
    assert.equal(esPush.data.txid, hwTriggerTx.getId());
    assert.equal(esPush.data.vaultId, "vault-hw-1");
    assert.equal(esPush.data.networkId, "regtest");
    assert.match(enPush.title, /Vault Security Alert/);

    // 6. Poll /notifications returns unacked notification for hw-dev1
    const notifRes1 = await fetch(`${wtBaseUrl}/regtest/watchtower/notifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pushToken: "ExponentPushToken[hw-dev1]" }),
    });
    assert.equal(notifRes1.status, 200);
    const notifJson1 = await notifRes1.json();
    assert.equal(notifJson1.notifications.length, 1);
    assert.equal(notifJson1.notifications[0].vaultId, "vault-hw-1");
    assert.equal(notifJson1.notifications[0].txid, hwTriggerTx.getId());

    // 7. Evict trigger from mempool -> monitor resets status to unseen and attemptCount to 0
    esplora.evictFromMempool(hwTriggerTx.getId());
    await monitorTransactions("regtest");
    assert.equal(
      db.prepare("SELECT status FROM vault_txids WHERE txid = ?").get(hwTriggerTx.getId()).status,
      "unseen",
    );

    // 8. Re-broadcast & mine trigger + 3 more blocks -> becomes irreversible and re-notifies
    esplora.addTx(hwTriggerTx, { confirmed: true, blockHeight: 101 });
    esplora.state.blocks.set(102, { hash: (102).toString(16).padStart(64, "0"), txids: [] });
    esplora.state.blocks.set(103, { hash: (103).toString(16).padStart(64, "0"), txids: [] });
    esplora.state.blocks.set(104, { hash: (104).toString(16).padStart(64, "0"), txids: [] });
    esplora.state.height = 104;
    await monitorTransactions("regtest");
    assert.equal(
      db.prepare("SELECT status FROM vault_txids WHERE txid = ?").get(hwTriggerTx.getId()).status,
      "irreversible",
    );
    assert.equal(sentPushes.length, 4);

    // 9. Acknowledge notification for hw-dev1 -> /notifications returns empty
    const ackRes = await fetch(`${wtBaseUrl}/regtest/watchtower/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[hw-dev1]",
        vaultId: "vault-hw-1",
      }),
    });
    assert.equal(ackRes.status, 200);

    const notifRes2 = await fetch(`${wtBaseUrl}/regtest/watchtower/notifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pushToken: "ExponentPushToken[hw-dev1]" }),
    });
    assert.equal(notifRes2.status, 200);
    const notifJson2 = await notifRes2.json();
    assert.equal(notifJson2.notifications.length, 0);

    // 10. Forged trigger tx NOT spending commitmentTxid -> verifyTriggerSpendingCommitment blocks push!
    const fakeVaultTx = buildVaultTx({ version: 3, seed: 91 });
    const fakeBackupTx = buildRewind2BackupTx({ vaultTx: fakeVaultTx });
    const unrelatedParent = buildVaultTx({ version: 3, seed: 92 });
    const unrelatedTrigger = buildTriggerTx({ vaultTx: unrelatedParent, version: 3, seed: 93 });
    esplora.addTx(fakeVaultTx, { confirmed: true, blockHeight: 104 });
    esplora.addTx(fakeBackupTx, { confirmed: true, blockHeight: 104 });

    const forgedRegRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[forged]",
        walletUUID: "wallet-forged",
        walletName: "Forged",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        vaults: [
          {
            vaultId: "vault-forged",
            vaultNumber: 1,
            triggerTxIds: [unrelatedTrigger.getId()],
            commitment: fakeVaultTx.toHex(),
            backupTx: fakeBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(forgedRegRes.status, 200);

    esplora.addTx(unrelatedTrigger, { confirmed: false });
    const pushesBefore = sentPushes.length;
    await monitorTransactions("regtest");
    assert.equal(sentPushes.length, pushesBefore);

    // 11. Device cap per vaultId (max 20 distinct pushTokens; idempotent re-register still 200; 21st -> 429)
    for (let i = 2; i <= 20; i++) {
      const capRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pushToken: `ExponentPushToken[forged-dev-${i}]`,
          walletUUID: "wallet-forged",
          walletName: "Forged",
          watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
          vaults: [
            {
              vaultId: "vault-forged",
              vaultNumber: 1,
              triggerTxIds: [unrelatedTrigger.getId()],
              commitment: fakeVaultTx.toHex(),
              backupTx: fakeBackupTx.toHex(),
            },
          ],
        }),
      });
      assert.equal(capRes.status, 200);
    }

    // Re-registering an existing device on a full vault stays idempotent (200)
    const idempotentRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[forged]",
        walletUUID: "wallet-forged",
        walletName: "Forged",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        vaults: [
          {
            vaultId: "vault-forged",
            vaultNumber: 1,
            triggerTxIds: [unrelatedTrigger.getId()],
            commitment: fakeVaultTx.toHex(),
            backupTx: fakeBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(idempotentRes.status, 200);

    // 21st distinct device is rejected with 429 Too Many Requests
    const overCapRes = await fetch(`${wtBaseUrl}/regtest/watchtower/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pushToken: "ExponentPushToken[forged-dev-21]",
        walletUUID: "wallet-forged",
        walletName: "Forged",
        watchtowerId: `${wtBaseUrl}/regtest/watchtower`,
        vaults: [
          {
            vaultId: "vault-forged",
            vaultNumber: 1,
            triggerTxIds: [unrelatedTrigger.getId()],
            commitment: fakeVaultTx.toHex(),
            backupTx: fakeBackupTx.toHex(),
          },
        ],
      }),
    });
    assert.equal(overCapRes.status, 429);
  } finally {
    setPushNotificationSender(undefined);
    closeAddressesDb("regtest");
    closeDb("regtest");
    if (wtServer) await closeServer(wtServer);
    await closeServer(esplora.server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
