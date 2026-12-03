import mongoose, { Document, Schema, Types } from 'mongoose';
import { EQUIPMENT_STATUSES, type EquipmentStatus } from './Equipment';

/**
 * assign: giao cho người đang không cầm gì từ kho · transfer: chuyển thẳng từ người A sang B
 * (A trả + B nhận trong một bước) · return: nhận lại về kho · status: đổi trạng thái
 * (repair/broken/lost/retired/available — luôn gỡ người cầm, fromUser giữ người cầm cuối).
 */
export const EQUIPMENT_LOG_ACTIONS = ['assign', 'transfer', 'return', 'status'] as const;
export type EquipmentLogAction = (typeof EQUIPMENT_LOG_ACTIONS)[number];

export interface IEquipmentLog extends Document {
  equipment: Types.ObjectId;
  action: EquipmentLogAction;
  fromUser?: Types.ObjectId | null;
  toUser?: Types.ObjectId | null;
  fromStatus?: EquipmentStatus | null;
  toStatus?: EquipmentStatus | null;
  note?: string;
  performedBy?: Types.ObjectId | null;
  createdAt: Date;
}

const equipmentLogSchema = new Schema<IEquipmentLog>(
  {
    equipment: { type: Schema.Types.ObjectId, ref: 'Equipment', required: true },
    action: { type: String, enum: EQUIPMENT_LOG_ACTIONS, required: true },
    fromUser: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    toUser: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    fromStatus: { type: String, enum: [...EQUIPMENT_STATUSES, null], default: null },
    toStatus: { type: String, enum: [...EQUIPMENT_STATUSES, null], default: null },
    note: { type: String, trim: true },
    performedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

equipmentLogSchema.index({ equipment: 1, createdAt: -1 });

export default mongoose.model<IEquipmentLog>('EquipmentLog', equipmentLogSchema);
