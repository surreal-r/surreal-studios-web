(function(){
/**
 * Transaction Categorizer
 * Smart auto-categorization with client matching, merchant mapping, and learning.
 *
 * v2 (app v1.10.0, bank data from Plaid):
 *   - Incoming money is only called Revenue when there is a real sign of income
 *     (a client's name, payroll, a payment app, a deposit, Plaid's INCOME tag).
 *     Anything else incoming is left uncategorized for review instead of being
 *     counted, because the goal ring adds up Revenue.
 *   - Money moved between Carson's own accounts (including paying a connected
 *     card) is a Transfer on both sides, found by pairing the two lines.
 *   - On a credit card, money in is a payment or a refund, never Revenue.
 *   - Refunds, returns, cashback and bank memo lines are not Revenue.
 *   - Merchant patterns match whole words and respect direction, so "MOBILE PYMT"
 *     is no longer a gas station and an outgoing Venmo is no longer a client payment.
 *   - A subscription only claims a charge whose amount is in the range of the plan's
 *     (half to double), so "Apple" no longer swallows every Apple charge.
 *   - A client is matched on the whole name, not on any one word of it.
 * Manual choices and learned rules always win, exactly as before.
 */

const STOP_WORDS = new Set(['the', 'and', 'for', 'llc', 'inc', 'co', 'of']);
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dayNum = (d) => { const t = Date.parse(d); return isNaN(t) ? null : Math.floor(t / 86400000); };
const centsOf = (n) => Math.round(Math.abs(Number(n) || 0) * 100);

// One side of a movement between two of his own accounts usually says so.
const TRANSFER_HINT = /transfer|xfer|trnsfr|payment|pymt|pmt\b|autopay|cardpymt|e-?pay|orig co name|capital one|discover|gemini|wells fargo|chase|vanguard/i;
const PAYMENT_TO_CARD = /cardpymt|card payment|e-?payment|payment[ -]+thank you|autopay|\bpymt\b|\bpmt\b|online payment|mobile payment|directpay/i;
const REFUND = /purchase return|\brefund|reversal|returned item|return authorized|chargeback|dispute credit|merchant credit/i;
const BANK_MEMO = /money now available|placed a hold|hold on one or more|acct ?verify|account verif|micro.?deposit|trial deposit/i;
const TRANSFER_TAGS = new Set(['TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS']);
// Money to or from other people is never one of his own transfers.
const PERSON_TO_PERSON = /zelle|venmo|paypal|cash app|apple cash/i;
const LOAN_ACCOUNT = /loan|nelnet|mortgage|mohela|navient|aidvantage/i;

// Plaid's own category, used only when nothing more specific matched.
const PLAID_OUT = {
  BANK_FEES: ['Expense', 'Fees', 0.9],
  FOOD_AND_DRINK: ['Expense', 'Food', 0.7],
  TRANSPORTATION: ['Expense', 'Transport', 0.7],
  TRAVEL: ['Expense', 'Travel', 0.7],
  GENERAL_MERCHANDISE: ['Expense', 'Shopping', 0.6],
  ENTERTAINMENT: ['Expense', 'Entertainment', 0.6],
  RENT_AND_UTILITIES: ['Expense', 'Utilities', 0.7],
  MEDICAL: ['Expense', 'Medical', 0.7],
  PERSONAL_CARE: ['Expense', 'Personal Care', 0.6],
  GENERAL_SERVICES: ['Expense', 'Services', 0.6],
  HOME_IMPROVEMENT: ['Expense', 'Home', 0.6],
  GOVERNMENT_AND_NON_PROFIT: ['Expense', 'Giving & Government', 0.6],
  LOAN_PAYMENTS: ['Expense', 'Debt Payment', 0.8],
};

class TransactionCategorizer {
  constructor() {
    // Known merchant patterns → category (tuned to Carson's real spending).
    // when: 'in' | 'out' limits a pattern to money coming in or going out.
    this.merchantPatterns = [
      // Internal money movement — his own transfers between his accounts
      { pattern: /online transfer\b.*\b(from|to)\b.*(besancon|surreal|chk|sav|checking|savings)|transfer (from|to) (chk|sav|checking|savings)|sequence.*transfer|\bseq:|^sequence sequence\b/i, category: 'Transfer', subcategory: 'Internal', confidence: 0.92 },
      // School: aid and refunds coming back are not business income; fees going out are
      { pattern: /schoolfees|school fees|financial aid|tuition|student refund/i, category: 'Transfer', subcategory: 'School Refund', confidence: 0.86, when: 'in' },
      { pattern: /schoolfees|school fees|tuition/i, category: 'Expense', subcategory: 'Education', confidence: 0.86, when: 'out' },
      // Debt payments (the paying side; a payment to a connected card is paired as a Transfer before this is reached)
      { pattern: /cardpymt|card payment|e-?payment|discover\s+e-?payment|gemini cardpymt|payment[ -]+thank you|autopay|(capital one|discover|gemini).*(pymt|pmt|payment)/i, category: 'Expense', subcategory: 'Credit Card Payment', confidence: 0.92, when: 'out' },
      { pattern: /affirm|klarna|upgrade,? inc|afterpay|paypal.*payin4|pypl payin4/i, category: 'Expense', subcategory: 'Debt Payment', confidence: 0.9, when: 'out' },
      { pattern: /nelnet|student.?loan/i, category: 'Expense', subcategory: 'Student Loan', confidence: 0.92, when: 'out' },
      // Subscriptions — his actual stack
      { pattern: /adobe|dropbox|openai|claude|anthropic|higgsfield|repurpose|elevenlabs|capcut|epidemic|frame\.?io|notion|canva|wispr/i, category: 'Subscription', subcategory: 'Software', confidence: 0.9, when: 'out' },
      { pattern: /skool\.com/i, category: 'Subscription', subcategory: 'Education (Time to Build)', confidence: 0.95, when: 'out' },
      { pattern: /rocket money/i, category: 'Subscription', subcategory: 'Finance Tools', confidence: 0.9, when: 'out' },
      { pattern: /spotify|netflix|hulu|youtube.*premium|xbox|microsoft\*xbox|playstation|crunchyroll/i, category: 'Subscription', subcategory: 'Entertainment', confidence: 0.9, when: 'out' },
      { pattern: /uber \*one|uber one/i, category: 'Subscription', subcategory: 'Memberships', confidence: 0.88, when: 'out' },
      // Business & gear
      { pattern: /b&h|bhphoto|adorama|amazon.*camera|sony.*store|smallrig|\bmoment\b|polar ?pro/i, category: 'Expense', subcategory: 'Equipment', confidence: 0.85, when: 'out' },
      { pattern: /skydive|\bjump\b|ifly|track ?day|surf ?shop/i, category: 'Expense', subcategory: 'Adventure (ALIVE)', confidence: 0.85, when: 'out' },
      // Transport & food
      { pattern: /\bgas\b|\bshell\b|chevron|\barco\b|\b76\b|exxon|\bmobil\b/i, category: 'Expense', subcategory: 'Transport', confidence: 0.8, when: 'out' },
      { pattern: /uber(?! \*?one)|lyft|parking/i, category: 'Expense', subcategory: 'Transport', confidence: 0.8, when: 'out' },
      { pattern: /doordash|chipotle|in-?n-?out|starbucks|mcdonald|\btaco|grubhub|raising cane/i, category: 'Expense', subcategory: 'Food', confidence: 0.85, when: 'out' },
      // Shopping
      { pattern: /tiktok shop|amazon(?!.*camera)|\btarget\b|walmart/i, category: 'Expense', subcategory: 'Shopping', confidence: 0.75, when: 'out' },
      { pattern: /apple cash|apple\.com[ \/]?bi/i, category: 'Expense', subcategory: 'Apple', confidence: 0.75, when: 'out' },
      // Fees & interest
      { pattern: /international purchase transaction fee|atm fee|overdraft|service charge|past due fee|late fee|insufficient funds fee|nsf fee/i, category: 'Expense', subcategory: 'Fees', confidence: 0.95, when: 'out' },
      { pattern: /interest.*charge|finance.*charge/i, category: 'Expense', subcategory: 'Interest', confidence: 0.95, when: 'out' },
      // Income
      { pattern: /overstock|payroll|direct dep/i, category: 'Revenue', subcategory: 'Overstock Beauty (Lab)', confidence: 0.85, when: 'in' },
      { pattern: /stripe|st-\w+.*stripe/i, category: 'Revenue', subcategory: 'Client Payment (Stripe)', confidence: 0.85, when: 'in' },
      // A friend paying back for food or gas is not a client payment
      { pattern: /zelle from.*\b(tacos?|lunch|dinner|breakfast|food|pizza|drinks?|groceries|gas|uber|split|tickets?)\b/i, category: 'Transfer', subcategory: 'Reimbursement', confidence: 0.75, when: 'in' },
      { pattern: /zelle from/i, category: 'Revenue', subcategory: 'Client Payment (Zelle)', confidence: 0.7, when: 'in' },
      { pattern: /zelle to/i, category: 'Expense', subcategory: 'Zelle Out', confidence: 0.7, when: 'out' },
      { pattern: /venmo|paypal/i, category: 'Revenue', subcategory: 'Client Payment', confidence: 0.5, when: 'in' },
      { pattern: /venmo/i, category: 'Expense', subcategory: 'Venmo Out', confidence: 0.6, when: 'out' },
      // An incoming wire to a business account is a client paying
      { pattern: /chips credit|fedwire credit|wire transfer (credit|in)|incoming wire|\bwt fed\b/i, category: 'Revenue', subcategory: 'Client Payment (Wire)', confidence: 0.6, when: 'in' },
      // A check, cash or mobile deposit is how client checks and cash jobs arrive
      { pattern: /deposit\b/i, category: 'Revenue', subcategory: 'Deposit', confidence: 0.6, when: 'in' },
      // Money back from a card issuer is a credit against spending, not income
      { pattern: /card rewards|cash ?back|rewards redemption|statement credit/i, category: 'Expense', subcategory: 'Cashback', confidence: 0.8, when: 'in' },
    ];
  }

  /**
   * Lines that are two halves of one movement between his own accounts:
   * the same amount, opposite signs, different accounts, a few days apart,
   * and both sides read like a transfer or payment. Returns id → the other line.
   */
  findTransferPairs(transactions) {
    const pairs = new Map();
    const usable = (transactions || []).filter(t => t && t.id != null && t.accountId && t.bankStatus !== 'not_at_bank' && dayNum(t.date) != null && centsOf(t.amount) > 0);
    const hint = (t) => {
      const text = (t.description || '') + ' ' + (t.merchant || '');
      if (PERSON_TO_PERSON.test(text)) return false;
      return TRANSFER_TAGS.has(String(t.plaidCategory || '').toUpperCase()) || TRANSFER_HINT.test(text);
    };
    const outs = new Map();
    for (const t of usable) {
      if (Number(t.amount) < 0) { const k = centsOf(t.amount); if (!outs.has(k)) outs.set(k, []); outs.get(k).push(t); }
    }
    for (const t of usable) {
      if (Number(t.amount) <= 0 || !hint(t)) continue;
      const pool = outs.get(centsOf(t.amount));
      if (!pool) continue;
      let best = null, bestGap = Infinity;
      for (const u of pool) {
        if (pairs.has(u.id) || u.accountId === t.accountId || !hint(u)) continue;
        const gap = Math.abs(dayNum(t.date) - dayNum(u.date));
        if (gap <= 4 && gap < bestGap) { best = u; bestGap = gap; }
      }
      if (best) { pairs.set(t.id, best); pairs.set(best.id, t); }
    }
    return pairs;
  }

  /**
   * Categorize a single transaction
   * @param {Object} transaction - The bank transaction
   * @param {Object} context - { revenue, expenses, subscriptions, categoryRules, accounts, pairs }
   * @returns {Object} { category, subcategory, confidence, method, linkedId }
   */
  categorize(transaction, context = {}) {
    const desc = (transaction.description || '').toLowerCase();
    const merchant = (transaction.merchant || '').toLowerCase();
    const text = desc + ' ' + merchant;
    const amount = Number(transaction.amount) || 0;
    const inflow = amount > 0;
    const accounts = context.accountsById || {};
    const acct = accounts[transaction.accountId] || null;
    const isLoan = !!acct && (acct.type === 'loan' || !!acct.loan || LOAN_ACCOUNT.test(acct.name || ''));
    const isCard = !!acct && acct.type === 'credit' && !isLoan;
    const tag = String(transaction.plaidCategory || '').toUpperCase();
    const squashed = text.replace(/[^a-z0-9]+/g, '');
    const results = [];

    // 1. Check user-defined category rules first (learned from corrections)
    if (context.categoryRules) {
      for (const rule of context.categoryRules) {
        let rulePattern;
        try { rulePattern = new RegExp(rule.pattern, 'i'); } catch (e) { continue; }
        if (rulePattern.test(desc) || rulePattern.test(merchant)) {
          results.push({ category: rule.category, subcategory: rule.subcategory, confidence: 0.95, method: 'user_rule', ruleName: rule.name });
        }
      }
    }

    // 2. A movement between his own accounts (both halves are in the data)
    const other = context.pairs && context.pairs.get(transaction.id);
    if (other) {
      const otherAcct = accounts[other.accountId] || null;
      const otherLoan = !!otherAcct && (otherAcct.type === 'loan' || !!otherAcct.loan || LOAN_ACCOUNT.test(otherAcct.name || ''));
      const cardSide = isCard || (!!otherAcct && otherAcct.type === 'credit' && !otherLoan);
      const sub = (isLoan || otherLoan) ? 'Loan Payment' : cardSide ? 'Credit Card Payment' : 'Internal';
      results.push({ category: 'Transfer', subcategory: sub, confidence: 0.93, method: 'transfer_pair' });
    }

    // 3. Bank memo lines (holds, releases, account verification pennies)
    if (BANK_MEMO.test(text)) {
      results.push({ category: 'Transfer', subcategory: 'Bank Memo', confidence: 0.9, method: 'bank_memo' });
    }

    // 4. Money coming in on a loan is a payment toward it; on a credit card, a payment or a refund
    if (isLoan && inflow) {
      results.push({ category: 'Transfer', subcategory: 'Loan Payment', confidence: 0.92, method: 'loan_payment' });
    }
    if (isCard && inflow) {
      if (tag === 'LOAN_PAYMENTS' || PAYMENT_TO_CARD.test(text)) results.push({ category: 'Transfer', subcategory: 'Credit Card Payment', confidence: 0.92, method: 'card_payment' });
      else results.push({ category: 'Expense', subcategory: 'Refund', confidence: 0.85, method: 'card_refund' });
    }

    // 5. Refunds and returns on any account
    if (inflow && REFUND.test(text)) {
      results.push({ category: 'Expense', subcategory: 'Refund', confidence: 0.85, method: 'refund' });
    }

    // 6. Client name matching: every significant word of the client's name (or of one
    //    "/"-separated alias) has to be in the description, in order, or the name written
    //    without spaces ("Studio 14" as "STUDIO14"). One shared word is not enough.
    if (context.revenue && inflow && !isCard && !isLoan) {
      const seen = new Set();
      for (const r of context.revenue) {
        const full = String((r && r.client) || '').replace(/ \(.*\)/, '').trim();
        if (!full || seen.has(full.toLowerCase())) continue;
        seen.add(full.toLowerCase());
        const hit = full.split('/').some(alias => {
          const tokens = alias.toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !STOP_WORDS.has(w));
          const words = tokens.filter(w => w.length >= 3);
          // in order, with at most two other words between ("DANIEL C BESANCON")
          if (words.length > 0 && new RegExp('\\b' + words.map(esc).join('\\b(?:[^a-z0-9]+[a-z0-9]+){0,2}?[^a-z0-9]+') + '\\b').test(text)) return true;
          const joined = tokens.join('');
          return tokens.length >= 2 && joined.length >= 6 && squashed.includes(joined);
        });
        if (hit) {
          results.push({ category: 'Revenue', subcategory: r.cat || 'Videography', confidence: 0.8, method: 'client_match', matchedClient: full, linkedId: r.id });
        }
      }
    }

    // 7. Subscription matching: the vendor's name, and an amount close to the plan's
    if (context.subscriptions && amount < 0) {
      for (const sub of context.subscriptions) {
        const vendorLower = String((sub && sub.vendor) || '').toLowerCase();
        if (!vendorLower) continue;
        // the whole vendor name: every word of it (plural or not), or the name run together
        const words = vendorLower.split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP_WORDS.has(w));
        const joined = vendorLower.replace(/[^a-z0-9]+/g, '');
        const allWords = words.length > 0 && words.every(w => new RegExp('\\b' + esc(w.replace(/s$/, '')) + 's?\\b').test(text));
        if (!allWords && !(joined.length >= 6 && squashed.includes(joined))) continue;
        const plan = Math.abs(Number(sub.amount) || 0);
        const close = !plan || (Math.abs(amount) >= plan * 0.5 && Math.abs(amount) <= plan * 2);
        results.push({
          category: 'Subscription', subcategory: sub.desc || sub.vendor, confidence: close ? 0.9 : 0.55,
          method: 'subscription_match', matchedSubscription: sub.vendor, linkedId: sub.id,
        });
      }
    }

    // 8. Merchant pattern matching
    for (const mp of this.merchantPatterns) {
      if (mp.when === 'in' && !inflow) continue;
      if (mp.when === 'out' && inflow) continue;
      if (mp.pattern.test(desc) || mp.pattern.test(merchant)) {
        results.push({ category: mp.category, subcategory: mp.subcategory, confidence: mp.confidence, method: 'merchant_pattern' });
      }
    }

    // 9. Origin mapping kept for rows the old feed tagged
    const originMap = {
      'DIRECT_DEPOSIT': { category: 'Revenue', subcategory: 'Direct Deposit', confidence: 0.7 },
      'CHECK_DEPOSIT': { category: 'Revenue', subcategory: 'Check Deposit', confidence: 0.7 },
      'CASHBACK': { category: 'Expense', subcategory: 'Cashback', confidence: 0.75 },
      'EXTERNAL_PULL': { category: 'Expense', subcategory: 'Withdrawal', confidence: 0.6 },
      'USER_PULL': { category: 'Expense', subcategory: 'Transfer', confidence: 0.5 },
      'RULE': { category: 'Expense', subcategory: 'Automated', confidence: 0.5 },
    };
    const mapped = originMap[transaction.origin];
    if (mapped) results.push({ category: mapped.category, subcategory: mapped.subcategory, confidence: mapped.confidence, method: 'sequence_origin' });

    // 10. Plaid's own tag
    if (!inflow && PLAID_OUT[tag]) {
      const [category, subcategory, confidence] = PLAID_OUT[tag];
      results.push({ category, subcategory, confidence, method: 'plaid_category' });
    } else if (inflow && tag === 'INCOME' && !isCard && !isLoan) {
      results.push({ category: 'Revenue', subcategory: 'Income', confidence: 0.6, method: 'plaid_category' });
    }

    // On a card or a loan, money in is never Revenue unless he has said so himself.
    let pool = results;
    if ((isCard || isLoan) && inflow) pool = results.filter(r => r.category !== 'Revenue' || r.method === 'user_rule');

    // 11. Nothing matched
    if (pool.length === 0) {
      if (inflow) return { category: null, subcategory: null, confidence: 0, method: 'needs_review' };
      return { category: 'Expense', subcategory: 'Outgoing', confidence: amount < 0 ? 0.5 : 0.3, method: amount < 0 ? 'direction' : 'amount_fallback' };
    }

    // Return highest confidence result (first one wins a tie)
    pool.sort((a, b) => b.confidence - a.confidence);
    return pool[0];
  }

  /**
   * Categorize a batch of transactions.
   * context.accounts (bank accounts) and context.allTransactions (every line, for
   * pairing transfers) are optional; without them the account-aware rules are skipped.
   */
  categorizeBatch(transactions, context = {}) {
    const accountsById = {};
    for (const a of (context.accounts || [])) if (a && a.id) accountsById[a.id] = a;
    const ctx = Object.assign({}, context, {
      accountsById,
      pairs: this.findTransferPairs(context.allTransactions || transactions),
    });
    return transactions.map(txn => {
      const result = this.categorize(txn, ctx);
      return {
        ...txn,
        category: result.category,
        subcategory: result.subcategory,
        categorization: {
          confidence: result.confidence,
          method: result.method,
          linkedId: result.linkedId || null,
          matchedClient: result.matchedClient || null,
          matchedSubscription: result.matchedSubscription || null
        },
        reviewed: result.confidence >= 0.85 // Auto-mark high confidence as reviewed
      };
    });
  }

  /**
   * The "Recategorize" button: re-run over every line he has not set by hand.
   * Left alone: lines he categorized himself, lines linked to a revenue or expense entry,
   * and lines that carry a category this categorizer did not give them (set in chat or by
   * an older build, so there is no method on record).
   * Changes data.bankTransactions in place and reports what moved.
   */
  recategorizeAll(data) {
    const all = (data && data.bankTransactions) || [];
    const locked = (t) => !t || (t.categorization && t.categorization.method === 'manual') || !!t.linkedRevenueId || !!t.linkedExpenseId
      || (!!t.category && !(t.categorization && t.categorization.method));
    const open = all.filter(t => !locked(t));
    const done = this.categorizeBatch(open, this._context(data, all));
    let i = 0, changed = 0, needsReview = 0;
    data.bankTransactions = all.map(t => {
      if (locked(t)) return t;
      const n = done[i++];
      if ((t.category || null) !== (n.category || null) || (t.subcategory || null) !== (n.subcategory || null)) changed++;
      if (!n.category && n.bankStatus !== 'not_at_bank') needsReview++;
      return n;
    });
    return { recategorized: done.length, changed, needsReview };
  }

  /**
   * After a sync: label only the lines nobody has looked at yet (no category and never
   * through the categorizer). Everything already labeled stays exactly as it is.
   */
  categorizeNew(data) {
    const all = (data && data.bankTransactions) || [];
    const fresh = (t) => !!t && !t.category && !(t.categorization && t.categorization.method);
    const open = all.filter(fresh);
    if (!open.length) return { categorized: 0 };
    const done = this.categorizeBatch(open, this._context(data, all));
    let i = 0;
    data.bankTransactions = all.map(t => (fresh(t) ? done[i++] : t));
    return { categorized: done.length };
  }

  _context(data, all) {
    return {
      revenue: data.revenue, expenses: data.expenses, subscriptions: data.subscriptions,
      categoryRules: data.categoryRules || [], accounts: data.bankAccounts || [], allTransactions: all,
    };
  }

  /**
   * Learn from a user correction — create a new category rule
   */
  createRule(transaction, correction) {
    // Extract the most distinctive part of the description for the pattern
    const desc = transaction.description || transaction.merchant || '';
    // Use merchant name if available, otherwise first 3+ words
    const patternSource = transaction.merchant || desc.split(/\s+/).slice(0, 3).join(' ');
    // Escape regex special chars
    const escaped = patternSource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return {
      id: 'cr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      name: `Auto: ${patternSource}`,
      pattern: escaped,
      category: correction.category,
      subcategory: correction.subcategory,
      createdFrom: transaction.id,
      createdAt: new Date().toISOString()
    };
  }

  /**
   * Get statistics on categorization quality
   */
  getStats(transactions) {
    const total = transactions.length;
    const categorized = transactions.filter(t => t.category).length;
    const reviewed = transactions.filter(t => t.reviewed).length;
    const highConfidence = transactions.filter(t => t.categorization?.confidence >= 0.85).length;
    const needsReview = transactions.filter(t => !t.reviewed && t.categorization?.confidence < 0.85).length;

    const byMethod = {};
    transactions.forEach(t => {
      const m = t.categorization?.method || 'unknown';
      byMethod[m] = (byMethod[m] || 0) + 1;
    });

    return { total, categorized, reviewed, highConfidence, needsReview, byMethod };
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = TransactionCategorizer;
if (typeof window !== 'undefined') window.__TransactionCategorizer = TransactionCategorizer; // browser build

})();
/* Surreal Studios — web bridge (iPhone / browser build).
 * Replaces the Electron preload: window.surreal talks straight to Surreal Cloud
 * (Supabase) with the same document shapes, the same _cloud stamps and the same
 * per-record CRM merge the Macs use. Mac-only features (Studio, Content, Brain,
 * Stayamo autopilot) answer "Mac only" instead of failing.
 */
(function () {
  const CFG = { url: 'https://agwufkqbmjxolsjfcjms.supabase.co', key: 'sb_publishable_b8eG32OdgtfWHRgRvvaOqw_65NEjjXp' };
  const WEB_VERSION = 'web 1.10.2';
  const SYNC_FIELDS = ['bankAccounts', 'bankTransactions', 'bankSyncStatus', 'socialMetrics', 'socialHistory', 'excludedSequenceAccounts', '_migrationVersion'];
  const POLL_MS = 45 * 1000;
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  };
  const deviceId = (function () { let id = LS.get('ss_device', null); if (!id) { id = 'iPhone-' + Math.random().toString(36).slice(2, 8); LS.set('ss_device', id); } return id; })();
  const log = (m) => { try { console.log('[Cloud]', m); } catch (e) {} };

  const sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
  const state = { user: null, lastSeenTs: 0, lastPull: null, dataCache: LS.get('ss_data', null), crm: null, pollTimer: null, crmPushTimer: null };
  const listeners = { data: [], status: [], crm: [] };
  const fire = (k, p) => listeners[k].forEach(f => { try { f(p); } catch (e) {} });

  async function currentUser() {
    try { const { data } = await sb.auth.getSession(); state.user = data && data.session && data.session.user || null; } catch (e) { state.user = null; }
    return state.user;
  }
  async function pullKey(key) {
    const u = state.user || await currentUser(); if (!u) return { ok: false, error: 'not linked' };
    const { data, error } = await sb.from('app_state').select('value, updated_at').eq('user_id', u.id).eq('key', key).maybeSingle();
    if (error) return { ok: false, error: error.message };
    return { ok: true, value: data ? data.value : null, updatedAt: data ? data.updated_at : null };
  }
  async function pushKey(key, value) {
    const u = state.user || await currentUser(); if (!u) return { ok: false, error: 'not linked' };
    const { error } = await sb.from('app_state').upsert({ user_id: u.id, key, value, updated_at: new Date().toISOString() }, { onConflict: 'user_id,key' });
    return error ? { ok: false, error: error.message } : { ok: true };
  }
  function status() { return { available: true, linked: !!state.user, email: state.user ? state.user.email : null, deviceId, lastPush: null, lastPull: state.lastPull, dirty: false, lastError: null, web: true }; }

  // ── finance doc (whole-doc, last-write-wins, same stamps as cloudStore.js) ──
  async function pullData(reason) {
    const r = await pullKey('data');
    if (!r.ok || !r.value) return null;
    state.lastPull = Date.now();
    const meta = r.value._cloud || {};
    const fresh = !!(meta.ts && meta.device !== deviceId && meta.ts > state.lastSeenTs);
    if (meta.ts) state.lastSeenTs = Math.max(state.lastSeenTs, meta.ts);
    state.dataCache = r.value; LS.set('ss_data', r.value);
    if (fresh && reason !== 'get') fire('data', { device: meta.device || 'another device' });
    return r.value;
  }
  async function getData() {
    if (await currentUser()) { const d = await pullData('get'); if (d) return d; }
    return state.dataCache;
  }
  async function saveData(doc) {
    if (!doc || typeof doc !== 'object') return false;
    if (!state.user) { state.dataCache = doc; LS.set('ss_data', doc); return true; }
    // the server (bank engine) owns the sync fields; never let a phone copy overwrite them
    const r = await pullKey('data');
    if (r.ok && r.value) for (const f of SYNC_FIELDS) if (r.value[f] !== undefined) doc[f] = r.value[f];
    doc._cloud = { device: deviceId, ts: Date.now() };
    state.lastSeenTs = doc._cloud.ts;
    state.dataCache = doc; LS.set('ss_data', doc);
    const p = await pushKey('data', doc);
    if (!p.ok) log('push failed: ' + p.error);
    return true;
  }

  // ── polling: the phone sees what the Macs and the engine write ──
  function startPoll() { stopPoll(); state.pollTimer = setInterval(() => { pullData('poll').catch(() => {}); if (state.crm) crmPull('poll').catch(() => {}); if (state.content) contentPull('poll').catch(() => {}); }, POLL_MS); }
  function stopPoll() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.user) { pullData('resume').catch(() => {}); if (state.crm) crmPull('resume').catch(() => {}); if (state.content) contentPull('resume').catch(() => {}); brainPull(false).catch(() => {}); } });

  // ── conversations + prompts ──
  async function getConversations() {
    if (!state.user) return LS.get('ss_convos', []);
    const { data, error } = await sb.from('conversations').select('data, updated_at').eq('user_id', state.user.id).order('updated_at', { ascending: false });
    if (error) return LS.get('ss_convos', []);
    const c = (data || []).map(r => r.data); LS.set('ss_convos', c); return c;
  }
  async function saveConversations(convos) {
    LS.set('ss_convos', convos || []);
    if (!state.user || !Array.isArray(convos)) return true;
    const rows = convos.filter(c => c && c.id != null).map(c => ({ user_id: state.user.id, id: String(c.id), data: c, updated_at: new Date().toISOString() }));
    if (rows.length) await sb.from('conversations').upsert(rows, { onConflict: 'user_id,id' });
    return true;
  }
  // same shape main.js serves: saved prompts + the content prompts spliced in (never persisted twice)
  function withContentPrompts(list) {
    try {
      const PROMPTS = (window.__contentPrompts || {}).PROMPTS || [];
      const out = (list || []).filter(p => !/^content-/.test(p.id || ''));
      const existing = list || [];
      for (const p of PROMPTS) {
        const idx = existing.findIndex(x => x.id === p.id);
        const rec = { id: p.id, name: p.name, prompt: p.prompt, brain: true, group: 'content', tools: p.tools || [] };
        if (idx >= 0) out.splice(Math.min(idx, out.length), 0, rec); else out.push(rec);
      }
      return out;
    } catch (e) { return list || []; }
  }
  async function getSystemPrompts() {
    let saved = null;
    if (state.user) { const r = await pullKey('system_prompts'); if (r.ok && Array.isArray(r.value)) { LS.set('ss_prompts', r.value); saved = r.value; } }
    if (!saved) saved = LS.get('ss_prompts', null);
    saved = (saved || []).slice();
    for (const d of (window.__defaultPrompts || [])) if (!saved.some(p => p && p.id === d.id)) saved.push(d); // Finance Advisor + General, like main.js always serves
    return withContentPrompts(saved);
  }
  async function saveSystemPrompts(p) { const own = (p || []).filter(x => !/^content-/.test(x.id || '')); LS.set('ss_prompts', own); if (state.user) await pushKey('system_prompts', own); return true; }

  // ── Claude chat, straight from the phone; mirrors services/claude.js (cached system, web search, pause_turn) ──
  function parseActions(text) {
    const actions = []; const re = /```json-action\s*([\s\S]*?)```/g; let m;
    while ((m = re.exec(text || '')) !== null) { try { actions.push(JSON.parse(m[1].trim())); } catch (e) {} }
    return actions;
  }
  async function chat(opts) {
    opts = opts || {};
    const apiKey = opts.apiKey || LS.get('ss_api_key', null);
    if (!apiKey) return { success: false, error: 'No API key. Add it in Settings.' };
    const model = opts.model || 'claude-opus-5';
    const system = [{ type: 'text', text: opts.systemPrompt || 'You are a helpful assistant.', cache_control: { type: 'ephemeral' } }];
    const brainCtx = opts.brainContext != null ? opts.brainContext : (opts.useBrain ? brainContext() : '');
    if (brainCtx) system.push({ type: 'text', text: brainCtx, cache_control: { type: 'ephemeral' } });
    const body = { model, max_tokens: 16000, system, messages: opts.messages || [] };
    if ((opts.tools || []).includes('web_search')) body.tools = [/opus-5|opus-4-[678]|sonnet-5|sonnet-4-6|fable/.test(model) ? { type: 'web_search_20260209', name: 'web_search', max_uses: 15 } : { type: 'web_search_20250305', name: 'web_search', max_uses: 15 }];
    const post = async () => {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        body: JSON.stringify(body),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + res.status));
      return j;
    };
    try {
      let r = await post(), hops = 0;
      while (r.stop_reason === 'pause_turn' && hops < 4) { hops++; body.messages = body.messages.concat([{ role: 'assistant', content: r.content }]); r = await post(); }
      if (r.stop_reason === 'refusal') return { success: false, error: 'Claude declined this request' };
      const text = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      if (!text) return { success: false, error: 'Model returned no text (stop_reason: ' + r.stop_reason + ')' };
      const sources = [];
      for (const b of (r.content || [])) if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const s of b.content) if (s && s.url) sources.push(s.url);
      const actions = parseActions(text);
      let contentApplied = [];
      if (opts.useBrain && actions.length) { try { contentApplied = contentApplyActions(actions, { source: 'chat', conversationId: opts.conversationId }); } catch (e) {} }
      return { success: true, content: text, actions, usage: r.usage, stopReason: r.stop_reason, sources, contentApplied };
    } catch (e) { return { success: false, error: e.message }; }
  }
  // file attach: a real picker, text files read in the browser (same shape the Mac returns)
  function openFileDialog() {
    return new Promise((resolve) => {
      const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; inp.accept = '.txt,.csv,.json,.md,.html,.js,.py,text/*';
      inp.style.display = 'none'; document.body.appendChild(inp);
      let done = false; const finish = (v) => { if (!done) { done = true; inp.remove(); resolve(v); } };
      inp.onchange = async () => {
        const out = [];
        for (const f of Array.from(inp.files || [])) { try { out.push({ path: f.name, name: f.name, size: f.size, content: (await f.text()).slice(0, 100000) }); } catch (e) {} }
        finish(out);
      };
      window.addEventListener('focus', () => setTimeout(() => finish([]), 1500), { once: true });
      inp.click();
    });
  }

  // ── bank engine: ask Surreal Cloud for a fresh pull from the banks, then adopt it ──
  async function syncBankBalances() {
    if (!state.user) return { success: false, error: 'Sign in to Surreal Cloud first' };
    let engine = false;
    try {
      const s = await pullKey('secrets');
      const token = s.ok && s.value && (s.value.syncTriggerToken || s.value.sync_trigger_token);
      if (token) {
        const r = await fetch(CFG.url + '/functions/v1/bank-sync', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-sync-token': token }, body: JSON.stringify({ refresh: true }) });
        engine = r.ok;
      }
    } catch (e) { log('engine trigger from phone failed: ' + e.message); }
    const d = await pullData('sync');
    return { success: true, cloud: true, engine, synced: d && d.bankAccounts ? d.bankAccounts.filter(a => !a.disconnected).length : 0 };
  }

  // ── bank connections: the plaid-link cloud function, called as the signed-in owner ──
  // Only the Supabase session token goes out. Plaid keys and bank access tokens live on the server and never come back.
  async function plaidCall(action, payload) {
    if (!(state.user || await currentUser())) return { ok: false, error: 'Sign in to Surreal Cloud first' };
    try {
      const { data } = await sb.auth.getSession();
      const tok = data && data.session && data.session.access_token;
      if (!tok) return { ok: false, error: 'Sign in to Surreal Cloud first' };
      const r = await fetch(CFG.url + '/functions/v1/plaid-link', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok, apikey: CFG.key }, body: JSON.stringify(Object.assign({}, payload || {}, { action })) });
      let j = null; try { j = await r.json(); } catch (e) {}
      if (!j) return { ok: false, error: 'Bank service did not answer (' + r.status + ')' };
      if (!r.ok && j.ok !== false) j = { ok: false, error: j.error || j.message || ('Bank service error ' + r.status) };
      return j;
    } catch (e) { return { ok: false, error: 'Could not reach the bank service. Check your connection.' }; }
  }

  // ── CRM: the real crm.js running on a localStorage "disk" ──
  function initCrm() {
    if (state.crm || !window.__crm || !window.__crm.CrmStore) return;
    state.crm = new window.__crm.CrmStore({ storePath: 'web', log, onChange: (why) => { fire('crm', { reason: why }); crmSchedulePush(); } });
  }
  function crmSchedulePush() { if (state.crmPushTimer) clearTimeout(state.crmPushTimer); state.crmPushTimer = setTimeout(() => { state.crmPushTimer = null; crmPush().catch(() => {}); }, 2000); }
  async function crmPush() { if (!state.crm || !state.user) return; const r = await pullKey('crm'); if (r.ok && r.value) state.crm.applyRemote(r.value); await pushKey('crm', state.crm.snapshot()); }
  async function crmPull(reason) {
    if (!state.crm || !state.user) return;
    const r = await pullKey('crm'); if (!r.ok) return;
    if (!r.value) { await crmPush(); return; }
    const localStamp = state.crm.snapshot()._updatedAt || 0;
    const changed = state.crm.applyRemote(r.value);
    if (changed) fire('crm', { reason: 'remote' });
    if (localStamp > (r.value._updatedAt || 0)) crmSchedulePush();
  }

  // ── AI Brain: read-only mirror the Mac pushes to cloud key 'brain' (v1.9.1 contentEngine.pushBrain) ──
  const BRAIN_TTL = 10 * 60 * 1000;
  state.brain = LS.get('ss_brain', null); state.brainAt = 0;
  async function brainPull(force) {
    if (!state.user) return state.brain;
    if (!force && state.brain && Date.now() - state.brainAt < BRAIN_TTL) return state.brain;
    const r = await pullKey('brain');
    if (r.ok && r.value) { state.brain = r.value; state.brainAt = Date.now(); LS.set('ss_brain', r.value); }
    else if (r.ok) state.brainAt = Date.now();
    return state.brain;
  }
  function brainContext() {
    const b = state.brain; if (!b || !b.context) return '';
    // the Mac's index of the bank can lag the phone; append what the phone holds so Claude never duplicates an idea
    let ctx = b.context;
    if (state.content) {
      const list = state.content.list().slice(0, 40).map(r => '- [' + r.id + '] ' + (r.title || '').slice(0, 80) + ' (' + r.stage + ')').join('\n');
      if (list) ctx = ctx.replace(/### CONTENT BANK[\s\S]*$/, '') + '### CONTENT BANK (what already exists, do not duplicate)\n' + list;
    }
    return ctx;
  }
  function brainStatus() {
    const b = state.brain;
    if (!b) return { available: false, web: true, cloud: true, docs: {}, path: '', configuredPath: '', bankCount: 0, inboxCount: 0, convoInboxCount: 0, hint: 'Open Surreal Studios on a Mac once (v1.9.1 or newer) and the brain appears here.' };
    const docs = {}; for (const k in (b.docs || {})) { const d = b.docs[k]; docs[k] = { file: d.file, exists: !!d.exists, size: d.size || 0, mtime: d.mtime }; }
    const age = b.updatedAt ? Math.round((Date.now() - b.updatedAt) / 60000) : null;
    return { available: true, web: true, cloud: true, docs, path: 'Surreal Cloud · mirrored from ' + (b.device || 'your Mac') + (age != null ? (age < 2 ? ' just now' : age < 120 ? ' ' + age + 'm ago' : ' ' + Math.round(age / 60) + 'h ago') : ''), configuredPath: b.path || '', bankCount: b.bankCount || 0, inboxCount: b.inboxCount || 0, convoInboxCount: b.convoInboxCount || 0, updatedAt: b.updatedAt };
  }

  // ── Content Engine: the real content.js on a localStorage disk, cloud key 'content', same per-record merge ──
  const C = () => window.__content, P = () => window.__contentPrompts;
  const running = new Map();
  function initContent() {
    if (state.content || !C() || !C().ContentStore) return;
    state.content = new (C().ContentStore)({ storePath: 'web', log, onChange: (why, payload) => { fire('content', Object.assign({ reason: why }, payload && payload.id ? { id: payload.id } : {})); contentSchedulePush(); } });
  }
  function contentSchedulePush() { if (state.contentPushTimer) clearTimeout(state.contentPushTimer); state.contentPushTimer = setTimeout(() => { state.contentPushTimer = null; contentPush().catch(() => {}); }, 2500); }
  async function contentPush() { if (!state.content || !state.user) return; const r = await pullKey('content'); if (r.ok && r.value) state.content.applyRemote(r.value); const p = await pushKey('content', state.content.snapshot()); if (!p.ok) log('content push failed: ' + p.error); }
  async function contentPull(reason) {
    initContent(); if (!state.content || !state.user) return;
    const r = await pullKey('content'); if (!r.ok) return;
    if (!r.value) { await contentPush(); return; }
    const localStamp = state.content.snapshot()._updatedAt || 0;
    state.content.applyRemote(r.value);
    if (localStamp > (r.value._updatedAt || 0)) contentSchedulePush();
  }
  function contentApplyActions(actions, meta) {
    initContent(); const store = state.content; if (!store) return [];
    meta = meta || {}; const desc = [];
    for (const a of (actions || [])) {
      if (!a || !a.action) continue; const d = a.data || {};
      try {
        if (a.action === 'add_idea') { const r = store.upsert(Object.assign({}, d, { id: undefined, source: meta.source || 'chat', conversationId: meta.conversationId || '' })); desc.push('Idea: ' + r.title); }
        else if (a.action === 'add_brief') {
          const payload = Object.assign({}, d);
          if (!payload.brief && (payload.corePoint || payload.spokenHooks)) payload.brief = payload;
          if (payload.id && store.get(payload.id)) { const r = store.upsert(Object.assign({}, payload, { stage: payload.stage || 'brief' })); desc.push('Brief: ' + r.title); }
          else { delete payload.id; const r = store.upsert(Object.assign({}, payload, { stage: 'brief', source: meta.source || 'chat', conversationId: meta.conversationId || '' })); desc.push('Brief: ' + r.title); }
        }
        else if (a.action === 'update_idea' && d.id && store.get(d.id)) { const r = store.upsert(d); desc.push('Updated: ' + r.title); }
        else if (a.action === 'add_script' && d.id && store.get(d.id)) { const r = store.upsert({ id: d.id, script: d.script || '', post: d.post || {} }); desc.push('Script: ' + r.title); }
        else if (a.action === 'add_research') {
          if (d.id && store.get(d.id)) { const r = store.upsert({ id: d.id, research: d.research || {} }); desc.push('Research: ' + r.title); }
          else if (d.research) { const r = store.upsert({ title: d.title || 'Viral scan ' + new Date().toISOString().slice(0, 10), research: d.research, stage: 'developing', tags: ['viral-scan'], source: meta.source || 'chat' }); desc.push('Research: ' + r.title); }
        }
        else if (a.action === 'set_stage' && d.id && store.get(d.id)) { const r = store.upsert({ id: d.id, stage: d.stage }); desc.push(r.title + ' → ' + r.stage); }
      } catch (e) { log('content action failed (' + a.action + '): ' + e.message); }
    }
    return desc;
  }
  async function contentRun(id, step, extra) {
    initContent(); const store = state.content, pr = P();
    if (!store || !pr) return { success: false, error: 'Content engine not loaded' };
    const spec = pr.PIPELINE[step]; if (!spec) return { success: false, error: 'unknown step ' + step };
    const rec = id ? store.get(id) : null; if (id && !rec) return { success: false, error: 'idea not found' };
    if (running.has(id || step)) return { success: false, error: 'already running' };
    const apiKey = LS.get('ss_api_key', null); if (!apiKey) return { success: false, error: 'No API key. Add it in Settings.' };
    running.set(id || step, step); fire('content', { reason: 'running', id, step });
    try {
      await brainPull(false);
      const p = pr.get(spec.promptId);
      const user = spec.build(rec || { id: '', title: extra || '', spark: extra || '' }, extra);
      const r = await chat({ apiKey, model: store.config().model || 'claude-opus-5', systemPrompt: p.prompt, brainContext: brainContext(), messages: [{ role: 'user', content: user }], tools: spec.tools });
      if (!r.success) return r;
      const applied = contentApplyActions(r.actions, { source: 'pipeline:' + step });
      if (rec) store.addActivity(rec.id, 'run', spec.label + (applied.length ? ': ' + applied.join(', ') : ' (no changes saved)'));
      if (rec && step === 'viral' && r.sources && r.sources.length && !(store.get(rec.id).research || {}).sources) store.upsert({ id: rec.id, research: { sources: r.sources.slice(0, 15) } });
      return { success: true, content: String(r.content || '').replace(/```json-action[\s\S]*?```/g, '').trim(), applied, usage: r.usage };
    } catch (e) { return { success: false, error: e.message }; }
    finally { running.delete(id || step); fire('content', { reason: 'done', id, step }); }
  }
  function contentListPayload() {
    initContent(); const c = C(); const store = state.content;
    const meta = c ? { stages: c.STAGES, stageLabels: c.STAGE_LABELS, types: c.TYPES, funnels: c.FUNNELS, funnelLabels: c.FUNNEL_LABELS, formats: c.FORMATS, platforms: c.PLATFORMS, closed: c.CLOSED } : {};
    if (!store) return { records: [], config: {}, stats: {}, meta, web: true };
    return { records: store.list(), config: store.config(), stats: store.stats(), meta, brain: brainStatus(), web: true };
  }
  listeners.content = [];

  const macOnly = (what) => async () => ({ ok: false, success: false, error: (what || 'This') + ' runs on your Mac, not on the phone.' });

  window.surreal = {
    // window chrome (no-ops on web)
    minimize() {}, maximize() {}, close() {},
    getData, saveData,
    getApiKey: async () => LS.get('ss_api_key', null),
    setApiKey: async (k) => { LS.set('ss_api_key', k); return true; },
    getConversations, saveConversations, getSystemPrompts, saveSystemPrompts,
    openFileDialog,
    chat,
    // banking: the cloud engine syncs, the plaid-link function connects
    syncBankBalances, plaid: plaidCall,
    categorizeTransaction: async ({ transactionId, category, subcategory }) => {
      const d = await getData(); if (!d || !d.bankTransactions) return { success: false, error: 'No transactions' };
      const t = d.bankTransactions.find(x => x.id === transactionId); if (!t) return { success: false, error: 'Transaction not found' };
      t.category = category; t.subcategory = subcategory; t.reviewed = true; t.categorization = { confidence: 1, method: 'manual' };
      // categorization is a sync-owned field, so write it without the overlay
      d._cloud = { device: deviceId, ts: Date.now() }; state.lastSeenTs = d._cloud.ts; state.dataCache = d; LS.set('ss_data', d);
      if (state.user) await pushKey('data', d);
      return { success: true };
    },
    // the same categorizer the Mac runs (services/transactionCategorizer.js, bundled into this file by build-web.py)
    recategorizeAll: async () => {
      const Cat = window.__TransactionCategorizer; if (!Cat) return { success: false, error: 'Recategorize is unavailable in this build' };
      const d = await getData(); if (!d || !Array.isArray(d.bankTransactions) || !d.bankTransactions.length) return { success: false, error: 'No transactions' };
      const c = new Cat(); const r = c.recategorizeAll(d);
      // categorization is a sync-owned field, so write it without the overlay (same path as a single correction above)
      d._cloud = { device: deviceId, ts: Date.now() }; state.lastSeenTs = d._cloud.ts; state.dataCache = d; LS.set('ss_data', d);
      if (state.user) { const p = await pushKey('data', d); if (!p.ok) return { success: false, error: 'Could not save: ' + p.error }; }
      return { success: true, recategorized: r.recategorized, changed: r.changed, needsReview: r.needsReview, stats: c.getStats(d.bankTransactions) };
    },
    speak: async (text) => { try { const u = new SpeechSynthesisUtterance(String(text || '').slice(0, 800)); u.lang = 'ja-JP'; u.rate = 0.9; speechSynthesis.speak(u); return { success: true }; } catch (e) { return { success: false, error: e.message }; } },
    getCategorizationStats: async () => ({}),
    // Surreal Cloud
    cloudStatus: async () => status(),
    cloudSignIn: async (email, password) => {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) return { ok: false, error: error.message };
      await currentUser(); fire('status', status()); startPoll(); initCrm(); crmPull('signin').catch(() => {}); contentPull('signin').catch(() => {}); brainPull(true).catch(() => {});
      return { ok: true, email };
    },
    cloudSignUp: async () => ({ ok: false, error: 'Sign-ups are closed. Use your Surreal Cloud login.' }),
    cloudSignOut: async () => { try { await sb.auth.signOut(); } catch (e) {} state.user = null; stopPoll(); fire('status', status()); return { ok: true }; },
    cloudSyncNow: async () => { if (!state.user) return { ok: false, error: 'not signed in' }; await pullData('manual'); await crmPull('manual'); return { ok: true }; },
    onCloudDataUpdate: (cb) => listeners.data.push(cb),
    onCloudStatusChanged: (cb) => listeners.status.push(cb),
    openExternal: async (url) => { if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener'); return true; },
    // CRM (identical store code to the Macs)
    crmList: async () => { initCrm(); if (!state.crm) return { records: [], config: {}, stations: (window.__crm || {}).STATIONS || {} }; return { records: state.crm.list(), config: state.crm.snapshot().config, stations: window.__crm.STATIONS }; },
    crmUpsert: async (rec) => { initCrm(); return state.crm && rec ? state.crm.upsert(rec) : null; },
    crmDelete: async (id) => { initCrm(); return state.crm ? state.crm.remove(id) : false; },
    crmActivity: async (id, type, text) => { initCrm(); return state.crm ? state.crm.addActivity(id, type, text) : null; },
    crmIngest: async (payload) => { initCrm(); if (!state.crm) return { added: 0, updated: 0 }; try { const raw = typeof payload === 'string' ? JSON.parse(payload) : payload; const items = Array.isArray(raw) ? raw : (raw.records || raw.targets || raw.leads || []); return state.crm.ingest(items, { source: (raw && raw.source) || 'paste', batch: (raw && raw.batch) || 'pasted', station: raw && raw.station }); } catch (e) { return { added: 0, updated: 0, error: e.message }; } },
    crmSyncNow: async () => { initCrm(); await crmPull('manual'); await crmPush(); return { ok: true, count: state.crm ? state.crm.list().length : 0 }; },
    crmInboxPaths: async () => [],
    crmSetConfig: async (partial) => { initCrm(); return state.crm && state.crm.setConfig ? state.crm.setConfig(partial || {}) : null; },
    onCrmUpdate: (cb) => listeners.crm.push(cb),
    // Mac-only subsystems
    stayamoGeocode: macOnly('Stayamo search'), stayamoSearch: macOnly('Stayamo search'), stayamoPrompt: macOnly('Stayamo'), stayamoRecord: macOnly('Stayamo'), stayamoPayload: macOnly('Stayamo'), stayamoQuota: async () => ({ ok: false }),
    // Content Engine (same store code as the Macs; Claude runs from the phone with the cloud-mirrored brain)
    contentList: async () => contentListPayload(),
    contentUpsert: async (rec) => { initContent(); return state.content && rec ? state.content.upsert(rec) : null; },
    contentDelete: async (id) => { initContent(); return state.content ? state.content.remove(id) : false; },
    contentActivity: async (id, type, text) => { initContent(); return state.content ? state.content.addActivity(id, type, text) : null; },
    contentConfig: async (partial) => { initContent(); return state.content ? state.content.setConfig(partial) : {}; },
    contentIngest: async (payload) => { initContent(); if (!state.content) return { added: 0, updated: 0 }; try { const raw = typeof payload === 'string' ? JSON.parse(payload) : payload; const items = Array.isArray(raw) ? raw : (raw.records || raw.ideas || raw.briefs || [raw]); return state.content.ingest(items, { source: 'paste' }); } catch (e) { return { added: 0, updated: 0, error: e.message }; } },
    contentApplyActions: async (actions, conversationId) => contentApplyActions(actions, { source: 'chat', conversationId }),
    contentRun: async (id, step, extra) => contentRun(id, step, extra),
    contentSyncNow: async () => { await contentPull('manual'); await contentPush(); await brainPull(true); return { ok: true, inbox: { added: 0 }, count: state.content ? state.content.list().length : 0, web: true }; },
    contentPrompts: async () => (P() ? P().PROMPTS.map(p => ({ id: p.id, name: p.name, brain: true, group: 'content', tools: p.tools || [] })) : []),
    onContentUpdate: (cb) => listeners.content.push(cb),
    // AI Brain (read-only mirror from the Mac)
    brainStatus: async () => { await brainPull(false).catch(() => {}); return brainStatus(); },
    brainSetPath: async () => { const s = brainStatus(); s.error = 'The brain folder lives on your Mac. The phone reads the copy your Mac mirrors to Surreal Cloud.'; return s; },
    brainReadDoc: async (key) => { await brainPull(false).catch(() => {}); const b = state.brain; return b && b.docs && b.docs[key] ? b.docs[key].text || '' : ''; },
    brainContextSize: async () => brainContext().length,
    brainOpen: async () => false,
    brainNote: macOnly('Brain notes'),
    studioConfig: async () => ({}), studioSetConfig: macOnly('Studio'), studioStyles: async () => [], studioStyleVerdict: macOnly('Studio'), studioStyleRequest: macOnly('Studio'), studioStyleRequests: async () => [], studioStyleRemove: macOnly('Studio'), studioResume: macOnly('Studio'), studioBrollIndex: macOnly('Studio'), studioRecordings: async () => [], studioJobs: async () => [], studioRunJob: macOnly('Studio'), studioPick: macOnly('Studio'), studioResult: macOnly('Studio'), studioObsConfig: async () => ({}), studioLaunchObs: macOnly('Studio'), studioRecorded: macOnly('Studio'), studioOpenPath: macOnly('Studio'), studioRevealPath: macOnly('Studio'), studioOpenTeleprompter: macOnly('Studio'), studioDraftPost: macOnly('Studio'), studioTeleprompterData: async () => ({}), onStudioUpdate() {}, onStudioTeleprompterSet() {},
    // updater (the web build updates itself on reload)
    getAppVersion: async () => WEB_VERSION, checkUpdatesNow: async () => ({ upToDate: true }), installUpdate: async () => ({ success: false, error: 'Reload the page to update.' }), onUpdateAvailable() {},
  };

  // restore an existing session, then start the watchers; open sign-in if there is none
  (async () => {
    const u = await currentUser();
    if (u) { startPoll(); initCrm(); crmPull('startup').catch(() => {}); contentPull('startup').catch(() => {}); brainPull(true).catch(() => {}); }
    window.__ssReady = true;
    fire('status', status());
  })();
  sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT') { state.user = null; stopPoll(); fire('status', status()); } });
})();
