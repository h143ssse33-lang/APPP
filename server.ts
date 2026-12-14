import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';
const DATA_DIR = path.resolve(__dirname, 'data');
const STORE_PATH = path.resolve(DATA_DIR, 'wallet-store.json');

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

interface ChatTurn {
  role: 'user' | 'model';
  text: string;
}

interface StoredTransaction {
  id: string;
  reference: string;
  title: string;
  subtitle: string;
  category: 'cliq' | 'transfer' | 'bill' | 'gaming' | 'store' | 'card' | 'cash' | 'shopping';
  direction: 'in' | 'out';
  amountJod: number;
  feeJod: number;
  timestamp: string;
  status: 'مكتمل' | 'قيد المراجعة';
  recipientOrMerchant?: string;
  voucherCode?: string;
  playerId?: string;
}

type BankCardTheme =
  | 'ahli'
  | 'cairo-amman'
  | 'orange-money'
  | 'arab-bank'
  | 'obsidian'
  | 'tangerine'
  | 'slate';

const VALID_CARD_THEMES = new Set<BankCardTheme>([
  'ahli',
  'cairo-amman',
  'orange-money',
  'arab-bank',
  'obsidian',
  'tangerine',
  'slate',
]);

const BANK_LABEL_BY_THEME: Record<string, string> = {
  ahli: 'البنك الأهلي الأردني',
  'cairo-amman': 'بنك القاهرة عمان',
  'orange-money': 'أورنج موني Orange Money',
  'arab-bank': 'البنك العربي',
};

function inferCardThemeFromBank(bank?: string): BankCardTheme {
  const b = (bank || '').toLowerCase();
  if (b.includes('القاهرة') || b.includes('cairo')) return 'cairo-amman';
  if (b.includes('أورنج') || b.includes('اورنج') || b.includes('orange')) return 'orange-money';
  if (b.includes('العربي') || b.includes('arab')) return 'arab-bank';
  return 'ahli';
}

interface StoredCard {
  id: string;
  label: string;
  network: 'Visa' | 'Mastercard';
  last4: string;
  fullNumber: string;
  expiry: string;
  cvv: string;
  balanceJod: number;
  monthlyLimitJod: number;
  frozen: boolean;
  theme: BankCardTheme;
  bankLabel?: string;
}

interface StoredPurchasedCode {
  id: string;
  itemTitle: string;
  packageLabel: string;
  code: string;
  amountJod: number;
  purchasedAt: string;
  accountInfo?: string;
  region?: string;
  kind: 'game' | 'store';
}

interface StoredNotification {
  id: string;
  title: string;
  body: string;
  time: string;
  read: boolean;
  type: 'transfer' | 'security' | 'offer' | 'store';
}

interface StoredTicket {
  id: string;
  subject: string;
  category: string;
  message: string;
  createdAt: string;
  status: 'مفتوحة' | 'تم الرد';
}

interface StoredUser {
  id: string;
  fullName: string;
  virtualPhone: string;
  normalizedPhone: string;
  cliqAlias: string;
  accountNumber: string;
  iban: string;
  email?: string;
  normalizedEmail?: string;
  avatarUrl?: string;
  city: string;
  kycLevel: string;
  preferredBank: string;
  passwordHash: string;
  deviceUnlockHash?: string;
  balanceJod: number;
  currency: 'JOD' | 'USD';
  paymentSound: 'apple-pay' | 'orange-money';
  hideBalance: boolean;
  darkMode: boolean;
  physicalCardFrozen: boolean;
  physicalCardLimitJod: number;
  primaryCardTheme?: BankCardTheme;
  fingerprintEnabled: boolean;
  faceAuthEnabled: boolean;
  transactions: StoredTransaction[];
  virtualCards: StoredCard[];
  purchasedCodes: StoredPurchasedCode[];
  notifications: StoredNotification[];
  supportTickets: StoredTicket[];
  createdAt: string;
}

interface PendingTransfer {
  id: string;
  reference: string;
  senderId: string;
  senderName: string;
  senderPhone: string;
  recipientName: string;
  normalizedPhone: string;
  rawPhoneOrAlias: string;
  recipientBank: string;
  amountJod: number;
  mode: string;
  note?: string;
  createdAt: string;
}

interface WalletStoreData {
  users: StoredUser[];
  sessions: Record<string, string>;
  pendingTransfers: PendingTransfer[];
}

const DEFAULT_AVATAR_URL = '/src/assets/images/user_avatar_haitham_1795716832726.jpg';

function sanitizeAvatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^\/src\/assets\/images\/[a-z0-9_]+\.(jpg|jpeg|png|webp)$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed) && trimmed.length <= 450_000) {
    return trimmed;
  }
  return undefined;
}

function normalizePhone(raw: string): string {
  const ascii = raw
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  const digits = ascii.replace(/\D/g, '');
  if (digits.startsWith('00962') && digits.length >= 13) {
    return `0${digits.slice(5)}`;
  }
  if (digits.startsWith('962') && digits.length >= 11) {
    return `0${digits.slice(3)}`;
  }
  if (digits.length === 9 && digits.startsWith('7')) {
    return `0${digits}`;
  }
  return digits;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function hashDeviceKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function verifyDeviceKey(key: string, storedSha: string): boolean {
  const actual = Buffer.from(hashDeviceKey(key), 'hex');
  const expected = Buffer.from(storedSha, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function generateReference(prefix = 'ATIR'): string {
  const rand = String(Math.floor(1000 + Math.random() * 9000));
  const tail = String(Date.now()).slice(-4);
  return `${prefix}-${tail}-${rand}`;
}

function generateVoucherCode(prefix = 'DIG'): string {
  const block = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${block()}-${block()}-${block()}`;
}

function buildStarterCards(): StoredCard[] {
  return [
    {
      id: `vc-${crypto.randomBytes(3).toString('hex')}`,
      label: 'بطاقة البنك الأهلي للتسوق',
      network: 'Visa',
      last4: '4829',
      fullNumber: '4532 7720 8834 4829',
      expiry: '09/29',
      cvv: '742',
      balanceJod: 245.5,
      monthlyLimitJod: 1000,
      frozen: false,
      theme: 'ahli',
      bankLabel: 'البنك الأهلي الأردني',
    },
    {
      id: `vc-${crypto.randomBytes(3).toString('hex')}`,
      label: 'بطاقة أورنج موني للاشتراكات',
      network: 'Mastercard',
      last4: '9103',
      fullNumber: '5491 1904 6621 9103',
      expiry: '11/28',
      cvv: '318',
      balanceJod: 68.0,
      monthlyLimitJod: 250,
      frozen: false,
      theme: 'orange-money',
      bankLabel: 'أورنج موني Orange Money',
    },
  ];
}

function buildStarterCodes(): StoredPurchasedCode[] {
  return [
    {
      id: 'code-1',
      itemTitle: 'Google Play',
      packageLabel: '$25 Google Play Card',
      code: 'GP9X-4K2M-88WQ-Z10P',
      amountJod: 18.1,
      purchasedAt: 'أمس · 08:15 م',
      kind: 'store',
    },
  ];
}

function createUserRecord(params: {
  fullName: string;
  virtualPhone: string;
  passwordHash: string;
  preferredBank?: string;
  cliqAlias?: string;
  avatarUrl?: string;
  deviceUnlockHash?: string;
}): StoredUser {
  const norm = normalizePhone(params.virtualPhone);
  const tail4 = norm.slice(-4).padStart(4, '7');
  const suffix = String(Math.floor(1000 + Math.random() * 9000));
  const cleanBank = params.preferredBank?.trim() || 'محفظة Warginltiqafa';
  const defaultAlias = params.cliqAlias || `WARG.${tail4}`;
  const cleanAvatar = sanitizeAvatarUrl(params.avatarUrl) || DEFAULT_AVATAR_URL;

  return {
    id: `usr-${crypto.randomBytes(6).toString('hex')}`,
    fullName: params.fullName.trim(),
    virtualPhone: params.virtualPhone.trim(),
    normalizedPhone: norm,
    cliqAlias: defaultAlias,
    accountNumber: `WARG-${tail4}-${suffix}`,
    iban: `JO94WARG00010000${tail4}${suffix}`,
    avatarUrl: cleanAvatar,
    city: 'عمّان، الأردن',
    kycLevel: 'حساب شخصي محمي بكلمة سر خاصة',
    preferredBank: cleanBank,
    passwordHash: params.passwordHash,
    deviceUnlockHash: params.deviceUnlockHash,
    balanceJod: 1842.75,
    currency: 'JOD',
    paymentSound: 'apple-pay',
    hideBalance: false,
    darkMode: false,
    physicalCardFrozen: false,
    physicalCardLimitJod: 2500,
    primaryCardTheme: inferCardThemeFromBank(cleanBank),
    fingerprintEnabled: true,
    faceAuthEnabled: true,
    transactions: [
      {
        id: `tx-init-${Date.now()}`,
        reference: generateReference('IN'),
        title: `رصيد افتتاحي — محفظة ${params.fullName.trim()}`,
        subtitle: `${cleanBank} · ${params.virtualPhone.trim()}`,
        category: 'cash',
        direction: 'in',
        amountJod: 1842.75,
        feeJod: 0,
        timestamp: 'الآن',
        status: 'مكتمل',
        recipientOrMerchant: 'Warginltiqafa Welcome Credit',
      },
    ],
    virtualCards: buildStarterCards(),
    purchasedCodes: buildStarterCodes(),
    notifications: [
      {
        id: `notif-init-${Date.now()}`,
        title: `أهلاً بك في محفظة Warginltiqafa يا ${params.fullName.trim()}`,
        body: `رقم التليفون ${params.virtualPhone.trim()} — حسابك محمي بكلمة سرك الخاصة وبصمة الإصبع والوجه.`,
        time: 'الآن',
        read: false,
        type: 'security',
      },
    ],
    supportTickets: [],
    createdAt: new Date().toISOString(),
  };
}

function loadStore(): WalletStoreData {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(STORE_PATH)) {
    try {
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<WalletStoreData>;
      if (Array.isArray(parsed.users)) {
        for (const u of parsed.users) {
          if (!u.avatarUrl) {
            u.avatarUrl = DEFAULT_AVATAR_URL;
          }
        }
        return {
          users: parsed.users,
          sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
          pendingTransfers: Array.isArray(parsed.pendingTransfers) ? parsed.pendingTransfers : [],
        };
      }
    } catch {
      // fall through to re-seed
    }
  }

  const seeded: WalletStoreData = {
    users: [
      createUserRecord({
        fullName: 'سارة العلي',
        virtualPhone: '0795550101',
        cliqAlias: 'SARA.ATIR',
        preferredBank: 'بنك الإسكان',
        avatarUrl: '/src/assets/images/avatar_portrait_woman_hijab_1797239264179.jpg',
        passwordHash: hashPassword(crypto.randomBytes(16).toString('hex')),
      }),
      createUserRecord({
        fullName: 'عمر الحسن',
        virtualPhone: '0795550202',
        cliqAlias: 'OMAR.ATIR',
        preferredBank: 'البنك العربي',
        avatarUrl: '/src/assets/images/avatar_portrait_man_modern_1797239264584.jpg',
        passwordHash: hashPassword(crypto.randomBytes(16).toString('hex')),
      }),
    ],
    sessions: {},
    pendingTransfers: [],
  };
  saveStore(seeded);
  return seeded;
}

function saveStore(data: WalletStoreData) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpPath = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function claimPendingTransfersForUser(store: WalletStoreData, user: StoredUser): boolean {
  if (!Array.isArray(store.pendingTransfers) || store.pendingTransfers.length === 0) {
    return false;
  }
  const userNormPhone = normalizePhone(user.normalizedPhone || user.virtualPhone);
  const userAlias = (user.cliqAlias || '').trim().toUpperCase();

  let claimedAny = false;
  const remaining: PendingTransfer[] = [];

  for (const t of store.pendingTransfers) {
    const phoneMatch = Boolean(t.normalizedPhone && userNormPhone && t.normalizedPhone === userNormPhone);
    const aliasMatch = Boolean(t.rawPhoneOrAlias && userAlias && t.rawPhoneOrAlias.toUpperCase() === userAlias);

    if ((phoneMatch || aliasMatch) && t.senderId !== user.id) {
      claimedAny = true;
      user.balanceJod = Number((user.balanceJod + t.amountJod).toFixed(2));
      const tx: StoredTransaction = {
        id: `tx-${Date.now()}-${crypto.randomBytes(2).toString('hex')}-in`,
        reference: t.reference,
        title: `تم استقبال حوالتك — ${t.amountJod.toFixed(2)} د.أ من ${t.senderName}`,
        subtitle: `${t.mode === 'cliq' ? 'كليك CliQ' : 'تحويل'} · ${t.recipientBank} · من ${t.senderPhone}${t.note ? ` · ${t.note}` : ''}`,
        category: t.mode === 'cliq' ? 'cliq' : 'transfer',
        direction: 'in',
        amountJod: t.amountJod,
        feeJod: 0,
        timestamp: 'الآن',
        status: 'مكتمل',
        recipientOrMerchant: t.senderName,
      };
      user.transactions = [tx, ...user.transactions];
      user.notifications = [
        {
          id: `notif-${Date.now()}-${crypto.randomBytes(2).toString('hex')}-r`,
          title: `تم استقبال حوالتك — تم استلام مبلغ ${t.amountJod.toFixed(2)} د.أ`,
          body: `وصلك تحويل من ${t.senderName} (الهاتف: ${t.senderPhone}) عبر ${t.recipientBank} وتمت إضافته إلى محفظتك (رصيدك الآن: ${user.balanceJod.toFixed(2)} د.أ)${t.note ? ` — ملاحظة: ${t.note}` : ''}`,
          time: 'الآن',
          read: false,
          type: 'transfer',
        },
        ...user.notifications,
      ];
    } else {
      remaining.push(t);
    }
  }

  if (claimedAny) {
    store.pendingTransfers = remaining;
  }
  return claimedAny;
}

function sanitizeUserWallet(u: StoredUser) {
  return {
    id: u.id,
    balanceJod: u.balanceJod,
    currency: u.currency,
    paymentSound: u.paymentSound,
    hideBalance: u.hideBalance,
    darkMode: u.darkMode,
    physicalCardFrozen: u.physicalCardFrozen,
    physicalCardLimitJod: u.physicalCardLimitJod,
    primaryCardTheme: u.primaryCardTheme || inferCardThemeFromBank(u.preferredBank),
    fingerprintEnabled: u.fingerprintEnabled,
    faceAuthEnabled: u.faceAuthEnabled,
    transactions: u.transactions,
    virtualCards: u.virtualCards,
    purchasedCodes: u.purchasedCodes,
    notifications: u.notifications,
    supportTickets: u.supportTickets,
    userProfile: {
      fullName: u.fullName,
      cliqAlias: u.cliqAlias,
      phone: u.virtualPhone,
      iban: u.iban,
      accountNumber: u.accountNumber,
      kycLevel: u.kycLevel,
      city: u.city,
      preferredBank: u.preferredBank,
      avatarUrl: u.avatarUrl || DEFAULT_AVATAR_URL,
    },
  };
}

function suggestUnusedPhone(store: WalletStoreData): string {
  const taken = new Set(store.users.map((u) => u.normalizedPhone));
  for (let i = 0; i < 40; i++) {
    const candidate = `079${Math.floor(1000000 + Math.random() * 8999999)}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `079${String(Date.now()).slice(-7)}`;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const store = loadStore();

  function getAuthUser(req: express.Request): { user: StoredUser; token: string } | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return null;
    const token = header.slice('Bearer '.length).trim();
    if (!token) return null;
    const userId = store.sessions[token];
    if (!userId) return null;
    const user = store.users.find((u) => u.id === userId);
    if (!user) return null;
    return { user, token };
  }

  // Suggest an unused virtual phone number
  app.get('/api/auth/suggest-phone', (_req, res) => {
    res.json({ virtualPhone: suggestUnusedPhone(store) });
  });

  // Register a brand new private account (Phone + Private Password)
  app.post('/api/auth/register', (req, res) => {
    const body = req.body as {
      fullName?: string;
      virtualPhone?: string;
      password?: string;
      preferredBank?: string;
      avatarUrl?: string;
      saveDeviceUnlock?: boolean;
    };

    const fullName = typeof body?.fullName === 'string' ? body.fullName.trim() : '';
    const virtualPhone = typeof body?.virtualPhone === 'string' ? body.virtualPhone.trim() : '';
    const password = typeof body?.password === 'string' ? body.password.trim() : '';
    const preferredBank =
      typeof body?.preferredBank === 'string' && body.preferredBank.trim()
        ? body.preferredBank.trim()
        : 'محفظة Warginltiqafa';
    const avatarUrl = sanitizeAvatarUrl(body?.avatarUrl);
    const saveDeviceUnlock = Boolean(body?.saveDeviceUnlock);

    if (fullName.length < 2) {
      res.status(400).json({ error: 'يرجى كتابة اسمك الشخصي (حرفين على الأقل).' });
      return;
    }
    const normPhone = normalizePhone(virtualPhone);
    if (normPhone.length < 7) {
      res.status(400).json({ error: 'يرجى إدخال رقم تليفون صالح (7 أرقام على الأقل). / Please enter a valid phone number.' });
      return;
    }
    if (password.length < 4) {
      res.status(400).json({ error: 'كلمة السر يجب أن تكون 4 أحرف أو أرقام على الأقل.' });
      return;
    }

    if (store.users.some((u) => u.normalizedPhone === normPhone)) {
      res.status(409).json({
        error: 'هذا الرقم مسجل مسبقاً لحساب آخر. اختر رقماً آخر أو انتقل لتسجيل الدخول.',
      });
      return;
    }

    let deviceUnlockKey: string | undefined;
    let deviceUnlockHash: string | undefined;
    if (saveDeviceUnlock) {
      deviceUnlockKey = crypto.randomBytes(24).toString('hex');
      deviceUnlockHash = hashDeviceKey(deviceUnlockKey);
    }

    const baseAlias = fullName
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 6)
      .toUpperCase();
    const alias = `${baseAlias || 'ATIR'}.${normPhone.slice(-4)}`;

    const user = createUserRecord({
      fullName,
      virtualPhone,
      passwordHash: hashPassword(password),
      preferredBank,
      cliqAlias: alias,
      avatarUrl,
      deviceUnlockHash,
    });

    store.users.push(user);
    claimPendingTransfersForUser(store, user);
    const token = crypto.randomBytes(32).toString('hex');
    store.sessions[token] = user.id;
    saveStore(store);

    res.status(201).json({
      token,
      deviceUnlockKey,
      wallet: sanitizeUserWallet(user),
    });
  });

  // Login with private phone + password
  app.post('/api/auth/login', (req, res) => {
    const body = req.body as {
      identifier?: string;
      virtualPhone?: string;
      password?: string;
      saveDeviceUnlock?: boolean;
    };

    const rawIdentifier =
      typeof body?.identifier === 'string'
        ? body.identifier.trim()
        : typeof body?.virtualPhone === 'string'
          ? body.virtualPhone.trim()
          : '';
    const password = typeof body?.password === 'string' ? body.password.trim() : '';
    const saveDeviceUnlock = Boolean(body?.saveDeviceUnlock);

    if (!rawIdentifier || !password) {
      res.status(400).json({ error: 'يرجى إدخال رقم التليفون مع كلمة السر. / Please enter your phone number and password.' });
      return;
    }

    const normPhone = normalizePhone(rawIdentifier);
    const user = store.users.find((u) => Boolean(normPhone && u.normalizedPhone === normPhone));

    if (!user) {
      res.status(404).json({
        error: 'لا يوجد حساب مسجل بهذا الرقم. يمكنك إنشاء حساب جديد الآن.',
      });
      return;
    }

    if (!verifyPassword(password, user.passwordHash)) {
      res.status(401).json({
        error: 'كلمة السر غير صحيحة — هذا الحساب خاص بصاحبه ولا يمكن الدخول إليه بكلمة سر خاطئة.',
      });
      return;
    }

    let deviceUnlockKey: string | undefined;
    if (saveDeviceUnlock) {
      deviceUnlockKey = crypto.randomBytes(24).toString('hex');
      user.deviceUnlockHash = hashDeviceKey(deviceUnlockKey);
    }

    claimPendingTransfersForUser(store, user);
    const token = crypto.randomBytes(32).toString('hex');
    store.sessions[token] = user.id;
    saveStore(store);

    res.json({
      token,
      deviceUnlockKey,
      wallet: sanitizeUserWallet(user),
    });
  });

  // Unlock saved device account via Fingerprint, Face ID, or Saved Password credential
  app.post('/api/auth/device-unlock', (req, res) => {
    const body = req.body as {
      virtualPhone?: string;
      deviceUnlockKey?: string;
    };

    const virtualPhone = typeof body?.virtualPhone === 'string' ? body.virtualPhone.trim() : '';
    const deviceUnlockKey =
      typeof body?.deviceUnlockKey === 'string' ? body.deviceUnlockKey.trim() : '';

    const normPhone = normalizePhone(virtualPhone);
    if (!normPhone || !deviceUnlockKey) {
      res.status(400).json({ error: 'بيانات الدخول المحفوظة غير مكتملة.' });
      return;
    }

    const user = store.users.find((u) => u.normalizedPhone === normPhone);
    if (!user || !user.deviceUnlockHash || !verifyDeviceKey(deviceUnlockKey, user.deviceUnlockHash)) {
      res.status(401).json({
        error: 'انتهت صلاحية الحفظ على هذا الجهاز. يرجى الدخول بكلمة سرك الخاصة.',
      });
      return;
    }

    claimPendingTransfersForUser(store, user);
    const token = crypto.randomBytes(32).toString('hex');
    store.sessions[token] = user.id;
    saveStore(store);

    res.json({
      token,
      wallet: sanitizeUserWallet(user),
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const auth = getAuthUser(req);
    if (auth) {
      delete store.sessions[auth.token];
      saveStore(store);
    }
    res.json({ ok: true });
  });

  // Current authenticated user wallet state (used on load + polling for incoming money)
  app.get('/api/wallet/me', (req, res) => {
    const auth = getAuthUser(req);
    if (!auth) {
      res.status(401).json({ error: 'انتهت الجلسة، يرجى تسجيل الدخول.' });
      return;
    }
    if (claimPendingTransfersForUser(store, auth.user)) {
      saveStore(store);
    }
    res.json({ wallet: sanitizeUserWallet(auth.user) });
  });

  // Public site recipients directory (never exposes password hashes or private balances)
  app.get('/api/users', (req, res) => {
    const auth = getAuthUser(req);
    if (!auth) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول لعرض قائمة المستفيدين.' });
      return;
    }

    const recipients = store.users
      .filter((u) => u.id !== auth.user.id)
      .map((u) => ({
        id: u.id,
        fullName: u.fullName,
        virtualPhone: u.virtualPhone,
        cliqAlias: u.cliqAlias,
        preferredBank: u.preferredBank,
        avatarUrl: u.avatarUrl || DEFAULT_AVATAR_URL,
      }));

    res.json({ users: recipients });
  });

  // Authoritative cross-user / CliQ transfer endpoint (matches by Phone or CliQ Alias)
  app.post('/api/transfers/send', (req, res) => {
    const auth = getAuthUser(req);
    if (!auth) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول لإرسال التحويل.' });
      return;
    }

    const body = req.body as {
      mode?: 'cliq' | 'money' | 'ewallet' | 'bank' | 'international';
      recipientName?: string;
      recipientPhone?: string;
      recipientBank?: string;
      amountJod?: number;
      feeJod?: number;
      note?: string;
    };

    const mode = body?.mode || 'cliq';
    const recipientName =
      typeof body?.recipientName === 'string' ? body.recipientName.trim().slice(0, 80) : '';
    const recipientPhone =
      typeof body?.recipientPhone === 'string' ? body.recipientPhone.trim().slice(0, 60) : '';
    const recipientBank =
      typeof body?.recipientBank === 'string' ? body.recipientBank.trim().slice(0, 60) : '';
    const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 160) : '';
    const amountJod = Number(body?.amountJod);
    const feeJod = Number(body?.feeJod || 0);

    if (recipientName.length < 2) {
      res.status(400).json({ error: 'يرجى كتابة اسم المستلم.' });
      return;
    }
    if (recipientBank.length < 2) {
      res.status(400).json({ error: 'يرجى اختيار البنك أو المحفظة المستلمة.' });
      return;
    }
    if (!Number.isFinite(amountJod) || amountJod <= 0 || amountJod > 50000) {
      res.status(400).json({ error: 'يرجى إدخال مبلغ صحيح أكبر من صفر.' });
      return;
    }
    if (!Number.isFinite(feeJod) || feeJod < 0) {
      res.status(400).json({ error: 'قيمة العمولة غير صالحة.' });
      return;
    }

    const sender = auth.user;
    const totalDebit = Number((amountJod + feeJod).toFixed(2));
    if (totalDebit > sender.balanceJod) {
      res.status(400).json({ error: 'رصيد المحفظة غير كافٍ لإتمام التحويل.' });
      return;
    }

    const normTargetPhone = normalizePhone(recipientPhone);
    const aliasTarget = recipientPhone.trim().toUpperCase();
    const nameTarget = recipientName.trim().toLowerCase();

    let matchedRecipient = store.users.find((u) => {
      const uNorm = normalizePhone(u.normalizedPhone || u.virtualPhone);
      if (normTargetPhone.length >= 7 && uNorm === normTargetPhone) return true;
      if (aliasTarget && u.cliqAlias.toUpperCase() === aliasTarget) return true;
      if (aliasTarget && u.accountNumber.toUpperCase() === aliasTarget) return true;
      if (aliasTarget && u.iban.toUpperCase() === aliasTarget) return true;
      return false;
    });

    if (!matchedRecipient && !normTargetPhone && !aliasTarget) {
      const exactNameMatches = store.users.filter(
        (u) => u.id !== sender.id && u.fullName.trim().toLowerCase() === nameTarget
      );
      if (exactNameMatches.length === 1) {
        matchedRecipient = exactNameMatches[0];
      }
    }

    if (matchedRecipient && matchedRecipient.id === sender.id) {
      res.status(400).json({ error: 'لا يمكنك إرسال حوالة لنفس حسابك.' });
      return;
    }

    const modeTitles: Record<string, string> = {
      cliq: 'تحويل كليك الفوري (CliQ)',
      money: 'حوالة مالية',
      ewallet: 'تحويل بين المحافظ',
      bank: 'تحويل بنكي',
      international: 'حوالة دولية',
    };

    const ref = generateReference(mode === 'cliq' ? 'CLQ' : 'TRF');
    const displayRecipient = matchedRecipient ? matchedRecipient.fullName : recipientName;
    const targetDetail = [recipientBank, recipientPhone, note].filter(Boolean).join(' · ');

    const senderTx: StoredTransaction = {
      id: `tx-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      reference: ref,
      title: `${modeTitles[mode] || 'تحويل'} — ${displayRecipient}`,
      subtitle: targetDetail,
      category: mode === 'cliq' ? 'cliq' : 'transfer',
      direction: 'out',
      amountJod,
      feeJod,
      timestamp: 'الآن',
      status: 'مكتمل',
      recipientOrMerchant: `${displayRecipient} · ${recipientBank}`,
    };

    sender.balanceJod = Number((sender.balanceJod - totalDebit).toFixed(2));
    sender.transactions = [senderTx, ...sender.transactions];
    sender.notifications = [
      {
        id: `notif-${Date.now()}-s`,
        title: `تم تحويل ${amountJod.toFixed(2)} د.أ إلى ${displayRecipient}`,
        body: matchedRecipient
          ? `تمت إضافة المبلغ إلى محفظة ${displayRecipient} ووصلته رسالة «تم استقبال حوالتك» · المرجع ${ref}`
          : `عبر ${recipientBank} · المرجع ${ref}`,
        time: 'الآن',
        read: false,
        type: 'transfer',
      },
      ...sender.notifications,
    ];

    let queuedForRecipient = false;
    if (matchedRecipient) {
      matchedRecipient.balanceJod = Number((matchedRecipient.balanceJod + amountJod).toFixed(2));
      const recipientTx: StoredTransaction = {
        id: `tx-${Date.now()}-${crypto.randomBytes(2).toString('hex')}-in`,
        reference: ref,
        title: `تم استقبال حوالتك — ${amountJod.toFixed(2)} د.أ من ${sender.fullName}`,
        subtitle: `${mode === 'cliq' ? 'كليك CliQ' : 'تحويل'} · ${recipientBank} · من ${sender.virtualPhone}${note ? ` · ${note}` : ''}`,
        category: mode === 'cliq' ? 'cliq' : 'transfer',
        direction: 'in',
        amountJod,
        feeJod: 0,
        timestamp: 'الآن',
        status: 'مكتمل',
        recipientOrMerchant: sender.fullName,
      };

      matchedRecipient.transactions = [recipientTx, ...matchedRecipient.transactions];
      matchedRecipient.notifications = [
        {
          id: `notif-${Date.now()}-r`,
          title: `تم استقبال حوالتك — تم استلام مبلغ ${amountJod.toFixed(2)} د.أ`,
          body: `وصلك تحويل من ${sender.fullName} (الهاتف: ${sender.virtualPhone}) عبر ${recipientBank} وتمت إضافته إلى محفظتك (رصيدك الآن: ${matchedRecipient.balanceJod.toFixed(2)} د.أ)${note ? ` — ملاحظة: ${note}` : ''}`,
          time: 'الآن',
          read: false,
          type: 'transfer',
        },
        ...matchedRecipient.notifications,
      ];
    } else if (normTargetPhone.length >= 7 || aliasTarget) {
      queuedForRecipient = true;
      store.pendingTransfers = [
        {
          id: `ptr-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          reference: ref,
          senderId: sender.id,
          senderName: sender.fullName,
          senderPhone: sender.virtualPhone,
          recipientName,
          normalizedPhone: normTargetPhone,
          rawPhoneOrAlias: aliasTarget,
          recipientBank,
          amountJod,
          mode,
          note: note || undefined,
          createdAt: new Date().toISOString(),
        },
        ...(store.pendingTransfers || []),
      ];
    }

    saveStore(store);

    res.json({
      transaction: senderTx,
      deliveredToSiteUser: Boolean(matchedRecipient),
      queuedForRecipient,
      recipientMatchedName: matchedRecipient?.fullName,
      wallet: sanitizeUserWallet(sender),
    });
  });

  // Server-authoritative mutations for bills, cash, game/store purchases, virtual cards, profile & settings
  app.post('/api/wallet/action', (req, res) => {
    const auth = getAuthUser(req);
    if (!auth) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول.' });
      return;
    }

    const user = auth.user;
    const body = req.body as { action?: string; payload?: Record<string, unknown> };
    const action = body?.action;
    const payload = (body?.payload || {}) as Record<string, unknown>;

    switch (action) {
      case 'execute-tx': {
        const title = String(payload.title || '').trim();
        const subtitle = String(payload.subtitle || '').trim();
        const category = (payload.category as StoredTransaction['category']) || 'transfer';
        const direction = payload.direction === 'in' ? 'in' : 'out';
        const amountJod = Number(payload.amountJod);
        const feeJod = Number(payload.feeJod || 0);
        const refPrefix = String(payload.refPrefix || 'ATIR');

        if (!title || !Number.isFinite(amountJod) || amountJod <= 0) {
          res.status(400).json({ error: 'بيانات العملية غير صالحة.' });
          return;
        }
        const total = Number((amountJod + feeJod).toFixed(2));
        if (direction === 'out' && total > user.balanceJod) {
          res.status(400).json({ error: 'رصيد المحفظة غير كافٍ لإتمام العملية.' });
          return;
        }

        const tx: StoredTransaction = {
          id: `tx-${Date.now()}`,
          reference: generateReference(refPrefix),
          title,
          subtitle,
          category,
          direction,
          amountJod,
          feeJod,
          timestamp: 'الآن',
          status: 'مكتمل',
          recipientOrMerchant: payload.recipientOrMerchant ? String(payload.recipientOrMerchant) : undefined,
          voucherCode: payload.voucherCode ? String(payload.voucherCode) : undefined,
          playerId: payload.playerId ? String(payload.playerId) : undefined,
        };

        user.balanceJod =
          direction === 'in'
            ? Number((user.balanceJod + amountJod).toFixed(2))
            : Number((user.balanceJod - total).toFixed(2));
        user.transactions = [tx, ...user.transactions];
        user.notifications = [
          {
            id: `notif-${Date.now()}`,
            title: direction === 'in' ? `رسالة إقبال حوالة — تم استلام مبلغ ${amountJod.toFixed(2)} د.أ` : title,
            body: `${subtitle} · المرجع ${tx.reference}`,
            time: 'الآن',
            read: false,
            type: 'transfer',
          },
          ...user.notifications,
        ];
        saveStore(store);
        res.json({ transaction: tx, wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'purchase-item': {
        const kind = payload.kind === 'game' ? 'game' : 'store';
        const itemName = String(payload.itemName || '').trim();
        const packageLabel = String(payload.packageLabel || '').trim();
        const priceJod = Number(payload.priceJod);
        const accountInfo = payload.accountInfo ? String(payload.accountInfo) : undefined;
        const region = payload.region ? String(payload.region) : undefined;

        if (!itemName || !packageLabel || !Number.isFinite(priceJod) || priceJod <= 0) {
          res.status(400).json({ error: 'بيانات الشراء غير صالحة.' });
          return;
        }
        if (priceJod > user.balanceJod) {
          res.status(400).json({ error: 'رصيد المحفظة غير كافٍ لإتمام الشراء.' });
          return;
        }

        const prefix = itemName.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || 'DIG';
        const generatedCode = generateVoucherCode(prefix);
        const detailParts = [
          kind === 'game' ? 'متجر الألعاب' : 'المتاجر والتطبيقات',
          region,
          accountInfo,
        ].filter(Boolean);

        const tx: StoredTransaction = {
          id: `tx-${Date.now()}`,
          reference: generateReference(prefix),
          title: `${itemName} — ${packageLabel}`,
          subtitle: detailParts.join(' · '),
          category: kind === 'game' ? 'gaming' : 'store',
          direction: 'out',
          amountJod: priceJod,
          feeJod: 0,
          timestamp: 'الآن',
          status: 'مكتمل',
          recipientOrMerchant: itemName,
          voucherCode: generatedCode,
          playerId: accountInfo,
        };

        const code: StoredPurchasedCode = {
          id: `code-${Date.now()}`,
          itemTitle: itemName,
          packageLabel,
          code: generatedCode,
          amountJod: priceJod,
          purchasedAt: 'الآن',
          accountInfo,
          region,
          kind,
        };

        user.balanceJod = Number((user.balanceJod - priceJod).toFixed(2));
        user.transactions = [tx, ...user.transactions];
        user.purchasedCodes = [code, ...user.purchasedCodes];
        user.notifications = [
          {
            id: `notif-${Date.now()}`,
            title: `تم شراء ${itemName} بنجاح`,
            body: `كود التفعيل (${generatedCode}) محفوظ في خزنة الأكواد.`,
            time: 'الآن',
            read: false,
            type: 'store',
          },
          ...user.notifications,
        ];
        saveStore(store);
        res.json({ transaction: tx, code, wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'create-card': {
        const label = String(payload.label || 'بطاقة افتراضية جديدة').trim();
        const network = payload.network === 'Visa' ? 'Visa' : 'Mastercard';
        const limitJod = Number(payload.limitJod || 500);
        const initialDepositJod = Number(payload.initialDepositJod || 0);

        if (initialDepositJod < 0 || initialDepositJod > user.balanceJod) {
          res.status(400).json({ error: 'الرصيد الرئيسي غير كافٍ لتغذية البطاقة.' });
          return;
        }
        const last4 = String(Math.floor(1000 + Math.random() * 9000));
        const mid1 = String(Math.floor(1000 + Math.random() * 9000));
        const mid2 = String(Math.floor(1000 + Math.random() * 9000));
        const prefix = network === 'Visa' ? '4532' : '5491';
        const fallbackThemes: BankCardTheme[] = ['ahli', 'cairo-amman', 'orange-money', 'arab-bank'];
        const requestedTheme = typeof payload.theme === 'string' ? (payload.theme as BankCardTheme) : undefined;
        const theme: BankCardTheme =
          requestedTheme && VALID_CARD_THEMES.has(requestedTheme)
            ? requestedTheme
            : fallbackThemes[user.virtualCards.length % fallbackThemes.length];
        const bankLabel =
          typeof payload.bankLabel === 'string' && payload.bankLabel.trim()
            ? payload.bankLabel.trim().slice(0, 60)
            : BANK_LABEL_BY_THEME[theme] || 'البنك الأهلي الأردني';

        const card: StoredCard = {
          id: `vc-${Date.now()}`,
          label,
          network,
          last4,
          fullNumber: `${prefix} ${mid1} ${mid2} ${last4}`,
          expiry: '11/30',
          cvv: String(Math.floor(100 + Math.random() * 900)),
          balanceJod: initialDepositJod,
          monthlyLimitJod: limitJod,
          frozen: false,
          theme,
          bankLabel,
        };

        user.balanceJod = Number((user.balanceJod - initialDepositJod).toFixed(2));
        user.virtualCards = [card, ...user.virtualCards];
        if (initialDepositJod > 0) {
          user.transactions = [
            {
              id: `tx-${Date.now()}`,
              reference: generateReference('CRD'),
              title: `إصدار وتغذية بطاقة افتراضية — ${card.label}`,
              subtitle: `${network} · **** ${last4}`,
              category: 'card',
              direction: 'out',
              amountJod: initialDepositJod,
              feeJod: 0,
              timestamp: 'الآن',
              status: 'مكتمل',
              recipientOrMerchant: card.label,
            },
            ...user.transactions,
          ];
        }
        user.notifications = [
          {
            id: `notif-${Date.now()}`,
            title: 'تم إصدار بطاقة افتراضية جديدة',
            body: `بطاقة ${network} منتهية بـ ${last4} جاهزة للشراء عبر الإنترنت.`,
            time: 'الآن',
            read: false,
            type: 'security',
          },
          ...user.notifications,
        ];
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'topup-card': {
        const cardId = String(payload.cardId || '');
        const amountJod = Number(payload.amountJod);
        const card = user.virtualCards.find((c) => c.id === cardId);
        if (!card || !Number.isFinite(amountJod) || amountJod <= 0 || amountJod > user.balanceJod) {
          res.status(400).json({ error: 'تأكد من المبلغ وتوفر الرصيد في المحفظة.' });
          return;
        }
        user.balanceJod = Number((user.balanceJod - amountJod).toFixed(2));
        card.balanceJod = Number((card.balanceJod + amountJod).toFixed(2));
        user.transactions = [
          {
            id: `tx-${Date.now()}`,
            reference: generateReference('TOP'),
            title: `تغذية بطاقة ${card.label}`,
            subtitle: `${card.network} · **** ${card.last4}`,
            category: 'card',
            direction: 'out',
            amountJod,
            feeJod: 0,
            timestamp: 'الآن',
            status: 'مكتمل',
            recipientOrMerchant: card.label,
          },
          ...user.transactions,
        ];
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'toggle-card-freeze': {
        const cardId = String(payload.cardId || '');
        const card = user.virtualCards.find((c) => c.id === cardId);
        if (card) card.frozen = !card.frozen;
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'mark-notification-read': {
        const notifId = String(payload.notificationId || '');
        user.notifications = user.notifications.map((n) =>
          n.id === notifId ? { ...n, read: true } : n
        );
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'mark-notifications-read': {
        user.notifications = user.notifications.map((n) => ({ ...n, read: true }));
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'update-preferences': {
        if (payload.currency === 'JOD' || payload.currency === 'USD') user.currency = payload.currency;
        if (payload.paymentSound === 'apple-pay' || payload.paymentSound === 'orange-money') {
          user.paymentSound = payload.paymentSound;
        }
        if (typeof payload.hideBalance === 'boolean') user.hideBalance = payload.hideBalance;
        if (typeof payload.darkMode === 'boolean') user.darkMode = payload.darkMode;
        if (typeof payload.physicalCardFrozen === 'boolean') user.physicalCardFrozen = payload.physicalCardFrozen;
        if (typeof payload.physicalCardLimitJod === 'number') user.physicalCardLimitJod = payload.physicalCardLimitJod;
        if (typeof payload.primaryCardTheme === 'string' && VALID_CARD_THEMES.has(payload.primaryCardTheme as BankCardTheme)) {
          user.primaryCardTheme = payload.primaryCardTheme as BankCardTheme;
        }
        if (typeof payload.fingerprintEnabled === 'boolean') user.fingerprintEnabled = payload.fingerprintEnabled;
        if (typeof payload.faceAuthEnabled === 'boolean') user.faceAuthEnabled = payload.faceAuthEnabled;
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'update-profile': {
        const nextName = typeof payload.fullName === 'string' ? payload.fullName.trim() : '';
        const nextPhone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
        const nextAlias = typeof payload.cliqAlias === 'string' ? payload.cliqAlias.trim() : '';
        const nextBank = typeof payload.preferredBank === 'string' ? payload.preferredBank.trim() : '';
        const nextCity = typeof payload.city === 'string' ? payload.city.trim() : '';
        const hasAvatar = typeof payload.avatarUrl === 'string';

        if (nextName) {
          if (nextName.length < 2) {
            res.status(400).json({ error: 'الاسم الكامل يجب أن يكون حرفين على الأقل.' });
            return;
          }
          user.fullName = nextName;
        }

        if (nextPhone) {
          const normPhone = normalizePhone(nextPhone);
          if (normPhone.length < 7) {
            res.status(400).json({ error: 'رقم الهاتف يجب أن يحتوي على 7 أرقام على الأقل.' });
            return;
          }
          const conflict = store.users.find(
            (u) => u.id !== user.id && u.normalizedPhone === normPhone
          );
          if (conflict) {
            res.status(409).json({ error: 'رقم الهاتف مستخدم بالفعل في حساب آخر.' });
            return;
          }
          user.virtualPhone = nextPhone;
          user.normalizedPhone = normPhone;
        }

        if (hasAvatar) {
          const cleanAvatar = sanitizeAvatarUrl(payload.avatarUrl);
          if (cleanAvatar === undefined) {
            res.status(400).json({ error: 'صيغة صورة الملف الشخصي غير مدعومة.' });
            return;
          }
          user.avatarUrl = cleanAvatar || DEFAULT_AVATAR_URL;
        }

        if (nextAlias) {
          if (nextAlias.length < 3) {
            res.status(400).json({ error: 'الاسم المستعار CliQ يجب أن يكون 3 أحرف على الأقل.' });
            return;
          }
          const conflict = store.users.find(
            (u) => u.id !== user.id && u.cliqAlias.toUpperCase() === nextAlias.toUpperCase()
          );
          if (conflict) {
            res.status(409).json({ error: 'اسم CliQ المستعار مستخدم بالفعل في حساب آخر.' });
            return;
          }
          user.cliqAlias = nextAlias.toUpperCase();
        }

        if (nextBank) user.preferredBank = nextBank;
        if (nextCity) user.city = nextCity;

        claimPendingTransfersForUser(store, user);
        saveStore(store);
        res.json({ wallet: sanitizeUserWallet(user) });
        return;
      }

      case 'submit-ticket': {
        const subject = String(payload.subject || '').trim();
        const category = String(payload.category || 'عام').trim();
        const message = String(payload.message || '').trim();
        if (!subject || !message) {
          res.status(400).json({ error: 'يرجى كتابة العنوان والتفاصيل.' });
          return;
        }
        const ticket: StoredTicket = {
          id: `TKT-${Math.floor(1000 + Math.random() * 9000)}`,
          subject,
          category,
          message,
          createdAt: 'الآن',
          status: 'مفتوحة',
        };
        user.supportTickets = [ticket, ...user.supportTickets];
        saveStore(store);
        res.json({ ticket, wallet: sanitizeUserWallet(user) });
        return;
      }

      default:
        res.status(400).json({ error: 'إجراء غير مدعوم.' });
    }
  });

  // Beginner AI Mode endpoint powered by @google/genai
  app.post('/api/ai/beginner-assistant', async (req, res) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'مفتاح GEMINI_API_KEY غير مضبوط في إعدادات الخادم (Settings > Secrets).',
      });
      return;
    }

    const body = req.body as {
      message?: string;
      history?: ChatTurn[];
      context?: {
        isAuthenticated?: boolean;
        chosenName?: string;
        currentMode?: string;
      };
    };

    const userMessage = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!userMessage) {
      res.status(400).json({ error: 'يرجى كتابة سؤالك للمساعد الذكي.' });
      return;
    }

    const historyText = Array.isArray(body.history)
      ? body.history
          .slice(-6)
          .map((turn) => `${turn.role === 'user' ? 'المستخدم' : 'المساعد'}: ${turn.text}`)
          .join('\n')
      : '';

    const ctx = body.context || {};
    const statusLine = ctx.isAuthenticated
      ? `المستخدم مسجل دخول حالياً باسم "${ctx.chosenName || 'غير محدد'}".`
      : `المستخدم حالياً في شاشة تسجيل الدخول. الاسم المكتوب حالياً: "${ctx.chosenName || 'لم يُكتب بعد'}". وضع الدخول الحالي: "${ctx.currentMode || 'غير محدد'}".`;

    const prompt = [
      statusLine,
      historyText ? `سجل المحادثة السابق:\n${historyText}` : '',
      `سؤال المستخدم الحالي:\n${userMessage}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction:
            'أنت مساعد ذكاء اصطناعي ودود داخل محفظة Warginltiqafa الرقمية، متخصص في مساعدة المبتدئين باللغة العربية أو الإنجليزية حسب سؤال المستخدم بشكل واضح ومختصر (3 إلى 5 جمل كحد أقصى). ' +
            'مهمتك مساعدة المبتدئ في: ' +
            '1) اختيار اسمه الشخصي وكتابته بنفسه وصورة ملفه الشخصي. ' +
            '2) إنشاء حساب جديد أو تسجيل الدخول برقم التليفون وكلمة سر خاصة به لا يستخدمها غيره، مع خيار "حفظ كلمة السر" على جهازه ليتمكن من الفتح السريع ببصمة الإصبع أو بصمة الوجه. ' +
            '3) شرح كيف يمكنه تعديل ملفه الشخصي وصورته في أي وقت أو التحويل عبر كليك لأي شخص مسجل برقم هاتفه ليصله إشعار فوري "رسالة إقبال حوالة".',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              reply: {
                type: Type.STRING,
                description: 'رد واضح ومباشر ومساعد للمبتدئين باللغة العربية.',
              },
              suggestedAction: {
                type: Type.STRING,
                description:
                  'One of: fill_demo_credentials, focus_name, switch_to_pin, switch_to_biometric, none',
              },
              guideTopic: {
                type: Type.STRING,
                description: 'Visual guide topic matching the answer: login, cliq, games, or wallet',
              },
              demoPhone: {
                type: Type.STRING,
                description: 'Optional Jordanian demo phone number like 0794821904',
              },
              demoPassword: {
                type: Type.STRING,
                description: 'Optional demo password like ATIR2026 or 482910',
              },
            },
            required: ['reply', 'suggestedAction', 'guideTopic'],
          },
        },
      });

      const inferGuideTopic = (text: string): 'login' | 'cliq' | 'games' | 'wallet' => {
        const lower = `${userMessage} ${text}`.toLowerCase();
        if (
          lower.includes('كليك') ||
          lower.includes('حوال') ||
          lower.includes('cliq') ||
          lower.includes('transfer') ||
          lower.includes('ارسال') ||
          lower.includes('استلام')
        ) {
          return 'cliq';
        }
        if (
          lower.includes('ألعاب') ||
          lower.includes('العاب') ||
          lower.includes('شحن') ||
          lower.includes('ببجي') ||
          lower.includes('جوجل') ||
          lower.includes('game') ||
          lower.includes('card')
        ) {
          return 'games';
        }
        if (
          !ctx.isAuthenticated ||
          lower.includes('دخول') ||
          lower.includes('حساب') ||
          lower.includes('بصم') ||
          lower.includes('كلمة سر') ||
          lower.includes('login') ||
          lower.includes('password')
        ) {
          return 'login';
        }
        return 'wallet';
      };

      const rawText = (response.text ?? '').trim();
      let parsed: {
        reply: string;
        suggestedAction: string;
        guideTopic?: string;
        demoPhone?: string;
        demoPassword?: string;
      };

      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = {
          reply:
            rawText ||
            'يمكنك اختيار اسمك وصورة ملفك الشخصي ثم إدخال رقم التليفون وكلمة السر الخاصة بك مع تفعيل حفظ كلمة السر للدخول ببصمة الإصبع أو الوجه. / Enter your name, phone number, and password to sign in.',
          suggestedAction: 'none',
        };
      }

      const validTopics = new Set(['login', 'cliq', 'games', 'wallet']);
      const guideTopic = validTopics.has(parsed.guideTopic || '')
        ? (parsed.guideTopic as 'login' | 'cliq' | 'games' | 'wallet')
        : inferGuideTopic(parsed.reply || '');

      res.json({
        reply: parsed.reply,
        suggestedAction: parsed.suggestedAction || 'none',
        guideTopic,
        demoPhone: parsed.demoPhone || undefined,
        demoPassword: parsed.demoPassword || undefined,
      });
    } catch (err) {
      console.error('Gemini beginner assistant error:', err);
      const msg =
        err instanceof Error ? err.message : 'حدث خطأ أثناء الاتصال بخدمة الذكاء الاصطناعي.';
      res.status(500).json({ error: msg });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build files not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Warginltiqafa Wallet server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
