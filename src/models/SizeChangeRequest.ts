import mongoose, { Document, Schema } from 'mongoose';

/** Yêu cầu đổi size học sinh gửi qua link đổi size — mỗi học sinh × trang phục giữ 1 bản mới nhất. */
export interface ISizeChangeRequest extends Document {
  customer: mongoose.Types.ObjectId;
  student: mongoose.Types.ObjectId;
  costume: mongoose.Types.ObjectId;
  currentSize: string;
  newSize: string;
  /** Ghi chú của học sinh, vd: "chỉ đổi chân váy" */
  note?: string;
}

const sizeChangeRequestSchema = new Schema<ISizeChangeRequest>(
  {
    customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    student: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    costume: { type: Schema.Types.ObjectId, ref: 'Costume', required: true },
    currentSize: { type: String, required: true, trim: true, maxlength: 20 },
    newSize: { type: String, required: true, trim: true, maxlength: 20 },
    note: { type: String, trim: true, maxlength: 200, default: '' },
  },
  { timestamps: true },
);

sizeChangeRequestSchema.index({ student: 1, costume: 1 }, { unique: true });

export default mongoose.model<ISizeChangeRequest>('SizeChangeRequest', sizeChangeRequestSchema);
