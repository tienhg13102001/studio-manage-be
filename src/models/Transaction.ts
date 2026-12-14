import mongoose, { Document, Schema, Types } from 'mongoose';

export interface ITransaction extends Document {
  customer?: Types.ObjectId | null;
  type: 'income' | 'expense';
  amount: number;
  categoryId: Types.ObjectId;
  description?: string;
  date: Date;
  createdBy?: Types.ObjectId;
  /**
   * "Kế toán đã xác nhận": khoản chi = KT đã hoàn tiền; khoản thu = KT đã xác nhận đã nhận tiền
   * (khoản thu chưa xác nhận KHÔNG được tính vào mọi tổng thu). Chỉ Kế toán (role 5) được đổi.
   * Trước đây tên là `accountantRefunded` (chỉ dùng cho khoản chi) — xem utils/migrateAccountantConfirmed.ts.
   */
  accountantConfirmed: boolean;
  /** Kế toán xác nhận khoản thu gần nhất (null khi chưa xác nhận / với khoản chi). */
  accountantConfirmedBy?: Types.ObjectId | null;
  accountantConfirmedAt?: Date | null;
  season?: Types.ObjectId | null;
}

const transactionSchema = new Schema<ITransaction>(
  {
    customer: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    type: { type: String, enum: ['income', 'expense'], required: true },
    amount: { type: Number, required: true, min: 0 },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
    description: { type: String, trim: true },
    date: { type: Date, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    accountantConfirmed: { type: Boolean, default: false },
    accountantConfirmedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    accountantConfirmedAt: { type: Date, default: null },
    season: { type: Schema.Types.ObjectId, ref: 'Season', default: null },
  },
  { timestamps: true },
);

transactionSchema.index({ date: 1 });
transactionSchema.index({ customer: 1 });
transactionSchema.index({ type: 1 });
transactionSchema.index({ season: 1 });
transactionSchema.index({ createdBy: 1, date: 1 });
transactionSchema.index({ season: 1, date: 1 });

export default mongoose.model<ITransaction>('Transaction', transactionSchema);
