/**
 * The eight news feeds (spec §4.1 news and rss; SPEC_NOTES N-018). One list drives the aggregate /api/news and
 * the per-source routes /api/<code>. URLs checked live on 2026-12-18; CryptoSlate (403 to servers) and BeInCrypto
 * (no answer) were replaced by CryptoPotato and U.Today as the owner decided.
 */
export type NewsSource = { code: string; name: string; url: string };

/** The eight news feeds (SPEC_NOTES N-018): one list drives the aggregate and the per-source routes. */
export const NEWS_SOURCES: readonly NewsSource[] = Object.freeze([
  { code: "ctnews", name: "Cointelegraph", url: "https://cointelegraph.com/rss" },
  { code: "cdnews", name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { code: "decnews", name: "Decrypt", url: "https://decrypt.co/feed" },
  { code: "blknews", name: "The Block", url: "https://www.theblock.co/rss.xml" },
  { code: "bmnews", name: "Bitcoin Magazine", url: "https://bitcoinmagazine.com/feed" },
  { code: "btcnews", name: "Bitcoinist", url: "https://bitcoinist.com/feed/" },
  { code: "cpnews", name: "CryptoPotato", url: "https://cryptopotato.com/feed/" },
  { code: "utnews", name: "U.Today", url: "https://u.today/rss.php" },
]);

/** Feeds answer an honest client name; some refuse browser-like agents (checked live). */
// nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_username -- an honest User-Agent string, not a credential
export const NEWS_USER_AGENT = "edger-one-news/1.0";
