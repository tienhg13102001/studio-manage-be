import { Types } from 'mongoose';
import Customer from '../models/Customer';
import Transaction from '../models/Transaction';
import { ACCOUNTANT_ROLE } from '../utils/accountantConfirmation';
import { escapeHtml } from '../utils/seoHtml';
import { notifyByRoles, notifyUser } from './telegramService';

/** Thông báo Telegram về khoản thu chờ / đã được Kế toán xác nhận. Không bao giờ throw. */

type Person = { _id?: unknown; name?: string | null; username?: string | null } | null | undefined;

const personName = (u: Person) => (u?.name || u?.username || 'Không rõ').trim();
const vnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')} đ`;

interface ClassInfo {
  className?: string;
  schoolId?: { name?: string } | null;
}

const classLabel = (c: ClassInfo | null | undefined) =>
  c?.className
    ? `${c.className}${c.schoolId?.name ? ` - ${c.schoolId.name}` : ''}`
    : 'Không gắn lớp';

const loadClass = async (customer: unknown): Promise<ClassInfo | null> => {
  if (!customer || !Types.ObjectId.isValid(String(customer))) return null;
  return Customer.findById(customer)
    .select('className schoolId')
    .populate('schoolId', 'name')
    .lean<ClassInfo | null>();
};

/** Khoản thu mới chờ duyệt → báo mọi Kế toán (role 5). */
export const notifyPendingIncome = (
  tx: { amount: number; customer?: unknown; description?: string | null },
  creator: Person,
): void => {
  void (async () => {
    const cls = await loadClass(tx.customer);
    const text =
      `🧾 <b>Khoản thu chờ Kế toán duyệt</b>\n` +
      `💰 <b>${vnd(tx.amount)}</b>\n` +
      `👥 Lớp: ${escapeHtml(classLabel(cls))}\n` +
      `🧑‍💼 Người tạo: ${escapeHtml(personName(creator))}` +
      (tx.description ? `\n📝 ${escapeHtml(tx.description)}` : '');
    await notifyByRoles([ACCOUNTANT_ROLE], text);
  })().catch((e: unknown) => console.error('[Telegram] báo khoản thu chờ duyệt thất bại:', e));
};

const MAX_LINES = 10;

/**
 * Kế toán vừa xác nhận các khoản thu `ids` → mỗi người tạo nhận MỘT tin gộp (bỏ qua người tạo chính
 * là Kế toán xác nhận).
 */
export const notifyIncomeConfirmed = (ids: Types.ObjectId[], confirmer: Person): void => {
  if (!ids.length) return;
  void (async () => {
    const txs = await Transaction.find({ _id: { $in: ids } })
      .select('amount description createdBy customer date')
      .populate({ path: 'customer', select: 'className schoolId', populate: 'schoolId' })
      .sort({ date: 1 })
      .lean<
        {
          amount: number;
          description?: string;
          createdBy?: Types.ObjectId | null;
          customer?: ClassInfo | null;
        }[]
      >();
    const byCreator = new Map<string, typeof txs>();
    for (const t of txs) {
      if (!t.createdBy || String(t.createdBy) === String(confirmer?._id)) continue;
      const key = String(t.createdBy);
      byCreator.set(key, [...(byCreator.get(key) ?? []), t]);
    }
    await Promise.all(
      [...byCreator].map(([userId, list]) => {
        const total = list.reduce((s, t) => s + t.amount, 0);
        const lines = list
          .slice(0, MAX_LINES)
          .map(
            (t) =>
              `• ${vnd(t.amount)} — ${escapeHtml(classLabel(t.customer))}` +
              (t.description ? ` — ${escapeHtml(t.description)}` : ''),
          );
        if (list.length > MAX_LINES) lines.push(`… và ${list.length - MAX_LINES} khoản khác`);
        const text =
          `✅ <b>Kế toán đã xác nhận nhận tiền</b>\n` +
          `${list.length} khoản thu · <b>${vnd(total)}</b>\n` +
          `${lines.join('\n')}\n` +
          `👤 Kế toán: ${escapeHtml(personName(confirmer))}`;
        return notifyUser(userId, text);
      }),
    );
  })().catch((e: unknown) => console.error('[Telegram] báo xác nhận khoản thu thất bại:', e));
};
