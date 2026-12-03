import mongoose, { Document, Schema } from 'mongoose';

export interface IEquipmentType extends Document {
  name: string;
  description?: string;
}

const equipmentTypeSchema = new Schema<IEquipmentType>(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
  },
  { timestamps: true },
);

export default mongoose.model<IEquipmentType>('EquipmentType', equipmentTypeSchema);
