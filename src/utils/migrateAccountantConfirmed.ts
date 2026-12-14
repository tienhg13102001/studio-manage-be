import '../config/loadEnv';

import mongoose from 'mongoose';

/**
 * Đổi tên `Transaction.accountantRefunded` → `accountantConfirmed` ("Kế toán đã xác nhận": chi = đã
 * hoàn tiền, thu = đã nhận) và đánh dấu các khoản thu cũ là đã nhận. An toàn khi deploy không dừng máy
 * (code cũ đọc / ghi `accountantRefunded`, code mới đọc / ghi `accountantConfirmed`) và idempotent.
 *
 * Dấu hiệu "giao dịch chưa từng được code mới xác nhận / bỏ xác nhận": KHÔNG có field
 * `accountantConfirmedAt` (code mới luôn ghi field này: tạo mới = null, KT đổi trạng thái = thời điểm /
 * null). Code cũ không biết field này.
 *
 *  1. Copy: giao dịch CHƯA có `accountantConfirmed` → `accountantConfirmed = (accountantRefunded === true)`.
 *     KHÔNG xoá `accountantRefunded` (code cũ còn chạy vẫn đọc).
 *  1b. Đồng bộ khoản chi trong lúc chuyển giao: khoản chi còn `accountantRefunded`, chưa có
 *     `accountantConfirmedAt`, mà hai cờ lệch nhau (KT đổi "đã hoàn" ở code cũ sau lần chạy trước) →
 *     lấy theo `accountantRefunded` (code cũ là nguồn đúng tới khi deploy xong).
 *  2. Khoản thu cũ = đã nhận: khoản thu chưa có `accountantConfirmedAt`, tạo trước mốc (`--before=ISO`,
 *     mặc định: lúc chạy; thiếu `createdAt` = cũ) → `accountantConfirmed = true`. Gồm cả khoản thu tạo
 *     trước khi có field `accountantRefunded`. Không đụng khoản thu code mới tạo (chờ duyệt) hay khoản
 *     KT đã chủ động bỏ xác nhận ở code mới.
 *  3. `--drop-old`: `$unset accountantRefunded` — chỉ chạy sau khi code mới đã deploy (bỏ qua nếu còn
 *     giao dịch chưa có `accountantConfirmed`). Sau bước này 1b không còn gì để đồng bộ.
 *
 * Mặc định dry-run (chỉ đếm); `--apply` mới ghi. Dùng `MONGO_URI` (hoặc `--uri-env=TÊN_BIẾN`).
 *
 *   yarn migrate:accountant-confirmed                      # dry-run
 *   yarn migrate:accountant-confirmed --apply              # bước 1 + 1b + 2
 *   yarn migrate:accountant-confirmed --apply --drop-old   # + bước 3 (sau deploy)
 *
 * Production (chạy TRƯỚC khi deploy code mới; container cũ chưa có file này): build ở local rồi đưa
 * file đã biên dịch vào container đang chạy qua stdin — không cần chép file lên VPS. `-w` đặt thư mục
 * để `require('../config/loadEnv')` và `mongoose` tìm thấy trong /app (mount read-only):
 *   (cd backend && yarn build)
 *   ssh <vps> 'docker exec -i -w /app/dist/utils studio-backend node - [--apply] [--drop-old]' \
 *     < backend/dist/utils/migrateAccountantConfirmed.js
 */

const argValue = (argv: string[], name: string): string | undefined =>
  argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const redact = (uri: string) => uri.replace(/\/\/[^@/]*@/, '//***@');

/** Khoản thu sau bước 1 vẫn chưa "đã nhận" (tính cả giá trị bước 1 sẽ copy khi dry-run). */
const notYetConfirmed = {
  $nor: [
    { accountantConfirmed: true },
    { accountantConfirmed: { $exists: false }, accountantRefunded: true },
  ],
};

/** Chưa từng được code mới xác nhận / bỏ xác nhận. */
const untouchedByNewCode = { accountantConfirmedAt: { $exists: false } };

/** Phần collection cần dùng (để kiểm thử bằng collection giả). */
export interface TxCollection {
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  updateMany(
    filter: Record<string, unknown>,
    update: Record<string, unknown> | Record<string, unknown>[],
  ): Promise<{ modifiedCount: number }>;
  aggregate<T>(pipeline: Record<string, unknown>[]): { toArray(): Promise<T[]> };
}

export interface MigrateOptions {
  apply: boolean;
  dropOld: boolean;
  /** Mốc: khoản thu tạo trước thời điểm này (do code cũ tạo) = đã nhận. */
  before: Date;
  log?: (msg: string) => void;
}

export interface MigrateResult {
  copied: number;
  /** Khoản chi đồng bộ lại từ `accountantRefunded` (bước 1b). */
  synced: number;
  markedReceived: number;
  dropped: number;
}

export const migrateAccountantConfirmed = async (
  col: TxCollection,
  { apply, dropOld, before, log = console.log }: MigrateOptions,
): Promise<MigrateResult> => {
  const result: MigrateResult = { copied: 0, synced: 0, markedReceived: 0, dropped: 0 };

  // ── Bước 1: copy accountantRefunded → accountantConfirmed ──
  const missing = { accountantConfirmed: { $exists: false } };
  const s1Total = await col.countDocuments(missing);
  const s1True = await col.countDocuments({ ...missing, accountantRefunded: true });
  log(
    `[1] Chưa có accountantConfirmed: ${s1Total} (sẽ = true: ${s1True}, = false: ${s1Total - s1True})`,
  );
  if (apply && s1Total) {
    const r = await col.updateMany(missing, [
      { $set: { accountantConfirmed: { $eq: ['$accountantRefunded', true] } } },
    ]);
    result.copied = r.modifiedCount;
    log(`    → đã ghi ${r.modifiedCount}`);
  }

  // ── Bước 1b: khoản chi đổi "đã hoàn" ở code cũ sau lần chạy trước → đồng bộ lại ──
  const drifted = {
    type: 'expense',
    accountantRefunded: { $exists: true },
    ...untouchedByNewCode,
    $and: [
      { accountantConfirmed: { $exists: true } },
      {
        $or: [
          { accountantRefunded: true, accountantConfirmed: { $ne: true } },
          { accountantRefunded: { $ne: true }, accountantConfirmed: true },
        ],
      },
    ],
  };
  const s1b = await col.countDocuments(drifted);
  log(`[1b] Khoản chi lệch với accountantRefunded (đổi ở code cũ): ${s1b}`);
  if (apply && s1b) {
    const r = await col.updateMany(drifted, [
      { $set: { accountantConfirmed: { $eq: ['$accountantRefunded', true] } } },
    ]);
    result.synced = r.modifiedCount;
    log(`    → đã ghi ${r.modifiedCount}`);
  }

  // ── Bước 2: khoản thu cũ (code mới chưa từng đụng, trước mốc) = đã nhận ──
  const noRefundField = await col.countDocuments({
    type: 'income',
    accountantRefunded: { $exists: false },
    ...untouchedByNewCode,
  });
  log(`[2] Khoản thu cũ không có field accountantRefunded (vẫn được xử lý): ${noRefundField}`);
  const oldIncome = {
    type: 'income',
    ...untouchedByNewCode,
    $or: [{ createdAt: { $lt: before } }, { createdAt: { $exists: false } }],
    ...notYetConfirmed,
  };
  const s2 = await col.countDocuments(oldIncome);
  const [s2Sum] = await col
    .aggregate<{
      total: number;
    }>([{ $match: oldIncome }, { $group: { _id: null, total: { $sum: '$amount' } } }])
    .toArray();
  log(
    `[2] Khoản thu cũ chưa "đã nhận": ${s2} (tổng ${(s2Sum?.total ?? 0).toLocaleString('vi-VN')} đ)`,
  );
  if (apply && s2) {
    const r = await col.updateMany(oldIncome, { $set: { accountantConfirmed: true } });
    result.markedReceived = r.modifiedCount;
    log(`    → đã ghi ${r.modifiedCount}`);
  }

  // ── Bước 3: xoá field cũ ──
  const hasOld = { accountantRefunded: { $exists: true } };
  const s3 = await col.countDocuments(hasOld);
  if (dropOld) {
    const stillMissing = await col.countDocuments(missing);
    log(`[3] Còn field accountantRefunded: ${s3}`);
    if (apply && stillMissing) {
      log(`    → BỎ QUA: còn ${stillMissing} giao dịch chưa có accountantConfirmed`);
    } else if (apply && s3) {
      const r = await col.updateMany(hasOld, { $unset: { accountantRefunded: '' } });
      result.dropped = r.modifiedCount;
      log(`    → đã xoá ở ${r.modifiedCount} giao dịch`);
    }
  } else {
    log(`[3] (không chạy — thêm --drop-old) còn field accountantRefunded: ${s3}`);
  }

  const pendingIncome = await col.countDocuments({
    type: 'income',
    accountantConfirmed: { $ne: true },
  });
  log(`\nSau cùng (theo DB hiện tại): khoản thu chưa xác nhận = ${pendingIncome}`);
  return result;
};

export const run = async (argv: string[] = process.argv.slice(2)): Promise<void> => {
  const apply = argv.includes('--apply');
  const dropOld = argv.includes('--drop-old');
  const uriEnv = argValue(argv, 'uri-env') ?? 'MONGO_URI';
  const uri = process.env[uriEnv];
  if (!uri) throw new Error(`Thiếu ${uriEnv}`);
  const beforeArg = argValue(argv, 'before');
  const before = beforeArg ? new Date(beforeArg) : new Date();
  if (Number.isNaN(before.getTime())) throw new Error(`--before không hợp lệ: ${beforeArg}`);

  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  console.log(`DB: ${redact(uri)} (${uriEnv})`);
  console.log(
    `Chế độ: ${apply ? 'APPLY (ghi)' : 'DRY-RUN (chỉ đếm)'}${dropOld ? ' + drop-old' : ''}`,
  );
  console.log(`Mốc khoản thu cũ: createdAt < ${before.toISOString()}\n`);
  try {
    await migrateAccountantConfirmed(
      mongoose.connection.collection('transactions') as unknown as TxCollection,
      { apply, dropOld, before },
    );
  } finally {
    await mongoose.disconnect();
  }
};

// Chạy trực tiếp (`node dist/utils/…js`) hoặc qua stdin (`node - < …js`, xem header)
if (require.main === module || module.id === '[stdin]' || module.filename?.endsWith('[stdin]')) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
