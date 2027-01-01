import { Request, Response } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import Student from '../models/Student';
import SizeChangeRequest from '../models/SizeChangeRequest';
import type { StudentResponse } from '../types/dto';
import { sendResponse } from '../utils/response';
import { accessibleCustomerIds, canAccessCustomer } from '../utils/customerScope';

export const getAll = async (req: Request, res: Response): Promise<void> => {
  const { customer, search, page = '1', limit = '50' } = req.query as Record<string, string>;
  const query: Record<string, unknown> = {};
  if (customer) {
    if (!(await canAccessCustomer(req, customer))) {
      sendResponse(res, 404, false, 'Not found');
      return;
    }
    query.customer = customer;
  } else {
    // CTV sale chỉ thấy học sinh của lớp mình tạo / phụ trách
    const ownIds = await accessibleCustomerIds(req);
    if (ownIds) query.customer = { $in: ownIds };
  }
  if (search) query.$text = { $search: search };
  const skip = (Number(page) - 1) * Number(limit);
  const [data, total, totalMale, totalFemale] = await Promise.all([
    Student.find(query)
      .sort({ name: 1 })
      .skip(skip)
      .limit(Number(limit))
      .populate('costumes')
      .lean<StudentResponse[]>(),
    Student.countDocuments(query),
    Student.countDocuments({ ...query, gender: 'male' }),
    Student.countDocuments({ ...query, gender: 'female' }),
  ]);
  sendResponse(res, 200, true, 'OK', data, {
    total,
    totalMale,
    totalFemale,
    page: Number(page),
    limit: Number(limit),
  });
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  const student = await Student.findById(req.params.id)
    .populate('costumes')
    .lean<StudentResponse | null>();
  if (!student) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  sendResponse(res, 200, true, 'OK', student);
};

export const create = async (req: Request, res: Response): Promise<void> => {
  const created = await Student.create(req.body);
  const student = await Student.findById(created._id).populate('costumes').lean<StudentResponse>();
  sendResponse(res, 201, true, 'Tạo học sinh thành công', student);
};

export const update = async (req: Request, res: Response): Promise<void> => {
  const student = await Student.findByIdAndUpdate(req.params.id, req.body, {
    new: true,
    runValidators: true,
  })
    .populate('costumes')
    .lean<StudentResponse | null>();
  if (!student) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  sendResponse(res, 200, true, 'Cập nhật thành công', student);
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  const student = await Student.findByIdAndDelete(req.params.id);
  if (!student) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  await SizeChangeRequest.deleteMany({ student: student._id });
  sendResponse(res, 200, true, 'Đã xóa học sinh');
};

const MAX_BULK = 500;

/** POST /students/bulk-delete { ids } — xoá nhiều học sinh kèm yêu cầu đổi size của họ. */
export const removeBulk = async (req: Request, res: Response): Promise<void> => {
  const { ids } = (req.body ?? {}) as { ids?: unknown };
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > MAX_BULK ||
    !ids.every((id) => typeof id === 'string' && isValidObjectId(id))
  ) {
    sendResponse(res, 400, false, `ids phải là danh sách 1–${MAX_BULK} mã học sinh`);
    return;
  }
  const requested = [...new Set(ids as string[])];
  const query: Record<string, unknown> = { _id: { $in: requested } };
  // CTV sale chỉ xoá được học sinh của lớp mình tạo / phụ trách; ngoài phạm vi → bỏ qua
  const ownIds = await accessibleCustomerIds(req);
  if (ownIds) query.customer = { $in: ownIds };

  const found = await Student.find(query).select('_id').lean<{ _id: Types.ObjectId }[]>();
  const foundIds = found.map((s) => s._id);
  let deleted = 0;
  if (foundIds.length) {
    ({ deletedCount: deleted } = await Student.deleteMany({ _id: { $in: foundIds } }));
    await SizeChangeRequest.deleteMany({ student: { $in: foundIds } });
  }
  sendResponse(res, 200, true, `Đã xóa ${deleted} học sinh`, {
    requested: requested.length,
    deleted,
  });
};
