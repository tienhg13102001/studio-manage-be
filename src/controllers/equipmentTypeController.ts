import { Request, Response } from 'express';
import mongoose from 'mongoose';
import EquipmentType from '../models/EquipmentType';
import Equipment from '../models/Equipment';
import { sendResponse } from '../utils/response';
import { canManageEquipment, EQUIPMENT_FORBIDDEN_MSG } from '../utils/permissions';

const USAGE_NAME_LIMIT = 3;

/** Giống hệt normalizeTypeName ở frontend (components/organisms/equipment/constants.ts) */
const normalizeTypeName = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ');

/** Chỉ nhận name + description; trả về thông báo lỗi nếu tên rỗng */
const parseBody = (body: Record<string, unknown>) => {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const description = typeof body?.description === 'string' ? body.description.trim() : undefined;
  return { name, description };
};

const isDuplicateName = async (name: string, excludeId?: string) => {
  const key = normalizeTypeName(name);
  const others = await EquipmentType.find(
    excludeId ? { _id: { $ne: excludeId } } : {},
    'name',
  ).lean();
  return others.some((t) => normalizeTypeName(t.name) === key);
};

const getUsageOf = async (id: string) => {
  const [equipmentCount, equipment] = await Promise.all([
    Equipment.countDocuments({ type: id }),
    Equipment.find({ type: id }).sort({ name: 1 }).limit(USAGE_NAME_LIMIT).select('name'),
  ]);
  return { equipmentCount, equipmentNames: equipment.map((e) => e.name) };
};

const denyUnlessManager = (req: Request, res: Response): boolean => {
  if (canManageEquipment(req.user)) return false;
  sendResponse(res, 403, false, EQUIPMENT_FORBIDDEN_MSG);
  return true;
};

export const getAll = async (_req: Request, res: Response): Promise<void> => {
  const types = await EquipmentType.find().sort({ name: 1 });
  sendResponse(res, 200, true, 'OK', types);
};

export const create = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { name, description } = parseBody(req.body);
  if (!name) {
    sendResponse(res, 400, false, 'Tên loại không được để trống');
    return;
  }
  if (await isDuplicateName(name)) {
    sendResponse(res, 409, false, 'Loại thiết bị đã tồn tại');
    return;
  }
  const type = await EquipmentType.create({ name, description });
  sendResponse(res, 201, true, 'Tạo loại thiết bị thành công', type);
};

export const update = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    sendResponse(res, 400, false, 'ID không hợp lệ');
    return;
  }
  if (!(await EquipmentType.exists({ _id: id }))) {
    sendResponse(res, 404, false, 'Không tìm thấy loại thiết bị');
    return;
  }
  const { name, description } = parseBody(req.body);
  if (!name) {
    sendResponse(res, 400, false, 'Tên loại không được để trống');
    return;
  }
  if (await isDuplicateName(name, id)) {
    sendResponse(res, 409, false, 'Loại thiết bị đã tồn tại');
    return;
  }
  const type = await EquipmentType.findByIdAndUpdate(
    id,
    { name, ...(description !== undefined && { description }) },
    { new: true, runValidators: true },
  );
  if (!type) {
    sendResponse(res, 404, false, 'Không tìm thấy loại thiết bị');
    return;
  }
  sendResponse(res, 200, true, 'Cập nhật thành công', type);
};

export const getUsage = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    sendResponse(res, 400, false, 'ID không hợp lệ');
    return;
  }
  if (!(await EquipmentType.exists({ _id: id }))) {
    sendResponse(res, 404, false, 'Không tìm thấy loại thiết bị');
    return;
  }
  sendResponse(res, 200, true, 'OK', await getUsageOf(id));
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  if (denyUnlessManager(req, res)) return;
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    sendResponse(res, 400, false, 'ID không hợp lệ');
    return;
  }
  if (!(await EquipmentType.exists({ _id: id }))) {
    sendResponse(res, 404, false, 'Không tìm thấy loại thiết bị');
    return;
  }
  const usage = await getUsageOf(id);
  if (usage.equipmentCount > 0) {
    sendResponse(res, 409, false, 'Loại thiết bị đang được sử dụng', usage);
    return;
  }
  await EquipmentType.findByIdAndDelete(id);
  sendResponse(res, 200, true, 'Đã xóa loại thiết bị');
};
