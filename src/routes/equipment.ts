import express, { Router } from 'express';
import { protect } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import * as c from '../controllers/equipmentController';

const router = Router();

// Xem: mọi tài khoản đăng nhập. Ghi: kiểm tra quyền trong controller (canManageEquipment).
router.use(protect);
// Body có thể kèm ảnh (data URL đã resize ở client); parser chung trong app.ts bỏ qua router này.
router.use(express.json({ limit: '3mb' }));

router.route('/').get(asyncHandler(c.getAll)).post(asyncHandler(c.create));
router.get('/:id/logs', asyncHandler(c.getLogs));
router.post('/:id/assign', asyncHandler(c.assign));
router.post('/:id/return', asyncHandler(c.returnToStorage));
router.post('/:id/status', asyncHandler(c.changeStatus));
router
  .route('/:id')
  .get(asyncHandler(c.getOne))
  .put(asyncHandler(c.update))
  .delete(asyncHandler(c.remove));

export default router;
