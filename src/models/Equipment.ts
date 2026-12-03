import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * available: trong kho · in_use: đang có người cầm · repair: đang sửa/bảo hành
 * broken: hỏng · lost: mất · retired: ngừng sử dụng (ẩn khỏi danh sách mặc định)
 */
export const EQUIPMENT_STATUSES = [
  'available',
  'in_use',
  'repair',
  'broken',
  'lost',
  'retired',
] as const;
export type EquipmentStatus = (typeof EQUIPMENT_STATUSES)[number];

/** Chỉ giao được thiết bị đang ở các trạng thái này (giao từ người A sang B = chuyển trực tiếp). */
export const ASSIGNABLE_STATUSES: readonly EquipmentStatus[] = ['available', 'in_use'];

export interface IEquipment extends Document {
  name: string;
  type?: Types.ObjectId | null;
  serial?: string;
  /** Ảnh JPEG data URL (~800px). Không trả về ở API danh sách. */
  image?: string | null;
  /** Ảnh nhỏ JPEG data URL (~160px) cho danh sách. */
  thumbnail?: string | null;
  purchasePrice?: number | null;
  purchaseDate?: Date | null;
  note?: string;
  status: EquipmentStatus;
  /** Người đang cầm (tài khoản nội bộ). null = trong kho / không ai cầm. */
  holder?: Types.ObjectId | null;
  heldSince?: Date | null;
}

const equipmentSchema = new Schema<IEquipment>(
  {
    name: { type: String, required: true, trim: true },
    type: { type: Schema.Types.ObjectId, ref: 'EquipmentType', default: null },
    serial: { type: String, trim: true },
    image: { type: String, default: null },
    thumbnail: { type: String, default: null },
    purchasePrice: { type: Number, min: 0, default: null },
    purchaseDate: { type: Date, default: null },
    note: { type: String, trim: true },
    status: { type: String, enum: EQUIPMENT_STATUSES, default: 'available' },
    holder: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    heldSince: { type: Date, default: null },
  },
  { timestamps: true },
);

equipmentSchema.index({ holder: 1 });
equipmentSchema.index({ type: 1 });

export default mongoose.model<IEquipment>('Equipment', equipmentSchema);
