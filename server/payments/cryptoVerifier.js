// ============================================================================
// STRICT ON-CHAIN TRANSFER VERIFIER & HANDS-FREE ADDRESS AUTO-SCANNER
// ============================================================================
const ERC20_TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const DEFAULT_ENDPOINTS = {
  ETH_RPC_URLS: [
    'https://ethereum-rpc.publicnode.com',
    'https://1rpc.io/eth',
    'https://eth.llamarpc.com',
  ],
  SOLANA_RPC_URLS: [
    'https://solana-rpc.publicnode.com',
    'https://api.mainnet-beta.solana.com',
    'https://1rpc.io/sol',
  ],
  BTC_API_URLS: ['https://mempool.space/api', 'https://blockstream.info/api'],
};

function endpoints(env, key, single) {
  const custom = String(env?.[single] || '').trim();
  return custom ? [custom, ...DEFAULT_ENDPOINTS[key]] : DEFAULT_ENDPOINTS[key];
}

export class CryptoVerifier {
  constructor({ env = {}, fetchImpl } = {}) {
    this.env = env;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  async _fetchJson(url, init = {}) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await this.fetch(url, { ...init, signal: controller.signal });
      if (res.status === 404) return { __notFound: true };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = res.headers?.get?.('content-type') || '';
      return ct.includes('json') ? await res.json() : await res.text();
    } finally {
      clearTimeout(t);
    }
  }

  async _rpc(urls, method, params) {
    let lastErr;
    for (const url of urls) {
      try {
        const data = await this._fetchJson(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        if (data?.error) throw new Error(data.error.message || 'RPC error');
        return data?.result ?? null;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('RPC unreachable');
  }

  async verifyTransfer({ asset, txHash, recipient }) {
    if (typeof txHash !== 'string') {
      return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction hash required' };
    }
    const hash = txHash.trim();
    if (!hash) return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction hash required' };
    if (!recipient) return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Recipient address missing' };
    if (asset.chain === 'bitcoin') return this._verifyBitcoin(hash, recipient);
    if (asset.chain === 'ethereum') return this._verifyEthereum(asset, hash, recipient);
    if (asset.chain === 'solana') return this._verifySolana(asset, hash, recipient);
    throw new Error(`Unsupported chain ${asset.chain}`);
  }

  /**
   * Automatically scans recent incoming transactions on the receiving wallet address
   * to detect unique micro-tagged crypto deposits without requiring the player to paste a txHash!
   */
  async scanAddressForDeposit({ asset, recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn }) {
    try {
      if (asset.chain === 'bitcoin') {
        return await this._scanBitcoinAddress({ recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn });
      }
      if (asset.chain === 'solana') {
        return await this._scanSolanaAddress({ asset, recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn });
      }
      if (asset.chain === 'ethereum') {
        return await this._scanEthereumAddress({ asset, recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn });
      }
    } catch {}
    return null;
  }

  async _scanBitcoinAddress({ recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn }) {
    const target = recipient.toLowerCase();
    for (const base of endpoints(this.env, 'BTC_API_URLS', 'BTC_API_URL')) {
      try {
        const txs = await this._fetchJson(`${base}/address/${recipient}/txs`);
        if (!Array.isArray(txs)) continue;
        for (const tx of txs.slice(0, 20)) {
          const txid = String(tx.txid || '');
          if (!txid || isClaimedFn?.(txid)) continue;
          if (tx.status?.block_time && tx.status.block_time < sinceUnixSec) continue;
          let sats = 0n;
          for (const out of tx.vout || []) {
            if (String(out.scriptpubkey_address || '').toLowerCase() === target) {
              sats += BigInt(out.value || 0);
            }
          }
          if (sats >= minRawUnits && sats <= maxRawUnits) {
            return txid;
          }
        }
        return null;
      } catch {}
    }
    return null;
  }

  async _scanSolanaAddress({ asset, recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn }) {
    const urls = endpoints(this.env, 'SOLANA_RPC_URLS', 'SOLANA_RPC_URL');
    let lookupAddr = recipient;
    if (asset.tokenMint) {
      const tokenAccs = await this._rpc(urls, 'getTokenAccountsByOwner', [
        recipient,
        { mint: asset.tokenMint },
        { encoding: 'jsonParsed' },
      ]);
      const firstPubkey = tokenAccs?.value?.[0]?.pubkey;
      if (firstPubkey) lookupAddr = firstPubkey;
    }
    const sigs = await this._rpc(urls, 'getSignaturesForAddress', [lookupAddr, { limit: 10 }]);
    if (!Array.isArray(sigs)) return null;
    for (const item of sigs) {
      if (!item?.signature || item.err) continue;
      if (item.blockTime && item.blockTime < sinceUnixSec) continue;
      if (isClaimedFn?.(item.signature)) continue;
      const v = await this._verifySolana(asset, item.signature, recipient);
      if (v.found && v.success && v.amountRaw >= minRawUnits && v.amountRaw <= maxRawUnits) {
        return item.signature;
      }
    }
    return null;
  }

  async _scanEthereumAddress({ asset, recipient, minRawUnits, maxRawUnits, sinceUnixSec, isClaimedFn }) {
    const urls = endpoints(this.env, 'ETH_RPC_URLS', 'ETH_RPC_URL');
    const target = recipient.toLowerCase();
    if (asset.tokenContract) {
      const headHex = await this._rpc(urls, 'eth_blockNumber', []);
      const head = parseInt(headHex, 16);
      const fromBlock = '0x' + Math.max(0, head - 320).toString(16);
      const paddedTo = '0x' + target.slice(2).padStart(64, '0');
      const logs = await this._rpc(urls, 'eth_getLogs', [
        {
          fromBlock,
          toBlock: 'latest',
          address: asset.tokenContract,
          topics: [ERC20_TRANSFER_TOPIC0, null, paddedTo],
        },
      ]);
      if (!Array.isArray(logs)) return null;
      for (const log of logs.slice(-15).reverse()) {
        const txHash = String(log.transactionHash || '');
        if (!txHash || isClaimedFn?.(txHash)) continue;
        const raw = BigInt(log.data || '0x0');
        if (raw >= minRawUnits && raw <= maxRawUnits) {
          return txHash;
        }
      }
      return null;
    }

    // Native ETH incoming scan via Blockscout v2 indexer + RPC verification in caller
    const data = await this._fetchJson(
      `https://eth.blockscout.com/api/v2/addresses/${recipient}/transactions?filter=to`
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const item of items.slice(0, 15)) {
      const txHash = String(item.hash || '');
      if (!txHash || isClaimedFn?.(txHash)) continue;
      if (item.timestamp && Date.parse(item.timestamp) / 1000 < sinceUnixSec) continue;
      const val = BigInt(item.value || '0');
      if (val >= minRawUnits && val <= maxRawUnits) {
        return txHash;
      }
    }
    return null;
  }

  async _verifyBitcoin(txid, recipient) {
    if (!/^[0-9a-fA-F]{64}$/.test(txid)) {
      return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Invalid Bitcoin transaction id' };
    }
    const target = recipient.toLowerCase();
    let lastErr;
    for (const base of endpoints(this.env, 'BTC_API_URLS', 'BTC_API_URL')) {
      try {
        const tx = await this._fetchJson(`${base}/tx/${txid}`);
        if (tx?.__notFound) {
          return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction not found on Bitcoin' };
        }
        let sats = 0n;
        for (const out of tx.vout || []) {
          if (String(out.scriptpubkey_address || '').toLowerCase() === target) {
            sats += BigInt(out.value || 0);
          }
        }
        let confirmations = 0;
        if (tx.status?.confirmed && tx.status.block_height) {
          const tip = Number(await this._fetchJson(`${base}/blocks/tip/height`));
          confirmations = tip >= tx.status.block_height ? tip - tx.status.block_height + 1 : 1;
        }
        return {
          found: true,
          success: true,
          amountRaw: sats,
          confirmations,
          pending: !tx.status?.confirmed,
          blockTime: tx.status?.block_time || null,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    return {
      found: false,
      amountRaw: 0n,
      confirmations: 0,
      blockTime: null,
      error: `Bitcoin API unavailable: ${lastErr?.message}`,
      retryable: true,
    };
  }

  async _verifyEthereum(asset, hash, recipient) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Invalid Ethereum transaction hash' };
    }
    const urls = endpoints(this.env, 'ETH_RPC_URLS', 'ETH_RPC_URL');
    const target = recipient.toLowerCase();
    try {
      const [tx, receipt, headHex] = await Promise.all([
        this._rpc(urls, 'eth_getTransactionByHash', [hash]),
        this._rpc(urls, 'eth_getTransactionReceipt', [hash]),
        this._rpc(urls, 'eth_blockNumber', []),
      ]);
      if (!tx) {
        return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction not found on Ethereum mainnet' };
      }
      if (!receipt) {
        return { found: true, success: true, amountRaw: 0n, confirmations: 0, blockTime: null, pending: true };
      }
      if (receipt.status !== '0x1') {
        return { found: true, success: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction reverted' };
      }
      const confirmations = Math.max(0, parseInt(headHex, 16) - parseInt(receipt.blockNumber, 16) + 1);
      let amount = 0n;
      if (asset.tokenContract) {
        const expectedContract = asset.tokenContract.toLowerCase();
        const paddedTo = '0x' + target.slice(2).padStart(64, '0');
        for (const log of receipt.logs || []) {
          if (
            String(log.address || '').toLowerCase() === expectedContract &&
            String(log.topics?.[0] || '').toLowerCase() === ERC20_TRANSFER_TOPIC0 &&
            String(log.topics?.[2] || '').toLowerCase() === paddedTo
          ) {
            amount += BigInt(log.data || '0x0');
          }
        }
      } else if (String(tx.to || '').toLowerCase() === target) {
        amount = BigInt(tx.value || '0x0');
      }
      let blockTime = null;
      try {
        const block = await this._rpc(urls, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
        blockTime = block?.timestamp ? parseInt(block.timestamp, 16) : null;
      } catch {}
      return {
        found: true,
        success: true,
        amountRaw: amount,
        confirmations,
        blockTime,
        sender: String(tx.from || '').toLowerCase(),
      };
    } catch (err) {
      return {
        found: false,
        amountRaw: 0n,
        confirmations: 0,
        blockTime: null,
        error: `Ethereum RPC unavailable: ${err.message}`,
        retryable: true,
      };
    }
  }

  async _verifySolana(asset, sig, recipient) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) {
      return { found: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Invalid Solana signature' };
    }
    const urls = endpoints(this.env, 'SOLANA_RPC_URLS', 'SOLANA_RPC_URL');
    try {
      const tx = await this._rpc(urls, 'getTransaction', [
        sig,
        { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
      ]);
      if (!tx) {
        const st = await this._rpc(urls, 'getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
        const s = st?.value?.[0];
        if (s && s.err) {
          return { found: true, success: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction failed on-chain' };
        }
        if (s && !s.err) {
          return { found: true, success: true, amountRaw: 0n, confirmations: 0, blockTime: null, pending: true };
        }
        return {
          found: false,
          amountRaw: 0n,
          confirmations: 0,
          blockTime: null,
          error: 'Transaction not found on Solana (or not finalized yet)',
        };
      }
      if (tx.meta?.err) {
        return { found: true, success: false, amountRaw: 0n, confirmations: 0, blockTime: null, error: 'Transaction failed on-chain' };
      }
      let amount = 0n;
      if (asset.tokenMint) {
        const pre = tx.meta?.preTokenBalances || [];
        for (const post of tx.meta?.postTokenBalances || []) {
          if (post.owner !== recipient || post.mint !== asset.tokenMint) continue;
          const preMatch = pre.find((p) => p.accountIndex === post.accountIndex && p.mint === post.mint);
          const delta = BigInt(post.uiTokenAmount?.amount || '0') - BigInt(preMatch?.uiTokenAmount?.amount || '0');
          if (delta > 0n) amount += delta;
        }
      } else {
        const staticKeys = (tx.transaction?.message?.accountKeys || []).map((k) =>
          typeof k === 'string' ? k : k?.pubkey
        );
        const loadedWritable = tx.meta?.loadedAddresses?.writable || [];
        const loadedReadonly = tx.meta?.loadedAddresses?.readonly || [];
        const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];
        const idx = allKeys.findIndex((k) => k === recipient);
        if (idx !== -1) {
          const delta = BigInt(tx.meta?.postBalances?.[idx] ?? 0) - BigInt(tx.meta?.preBalances?.[idx] ?? 0);
          if (delta > 0n) amount = delta;
        }
      }
      return { found: true, success: true, amountRaw: amount, confirmations: 32, blockTime: tx.blockTime || null };
    } catch (err) {
      return {
        found: false,
        amountRaw: 0n,
        confirmations: 0,
        blockTime: null,
        error: `Solana RPC unavailable: ${err.message}`,
        retryable: true,
      };
    }
  }

  static isValidAddress(asset, address) {
    if (typeof address !== 'string') return false;
    const a = address.trim();
    if (asset.chain === 'bitcoin') return /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a);
    if (asset.chain === 'ethereum') return /^0x[0-9a-fA-F]{40}$/.test(a);
    if (asset.chain === 'solana') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
    return false;
  }
}
