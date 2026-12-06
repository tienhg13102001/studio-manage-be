import { Router } from 'express';
import { protect } from '../middleware/auth';
import { asyncHandler } from '../utils/asyncHandler';
import { sendResponse } from '../utils/response';
import { canViewReports, REPORT_FORBIDDEN_MSG } from '../utils/permissions';
import * as c from '../controllers/reportController';

const router = Router();

// Chỉ Superadmin & Admin (REPORT_VIEWER_ROLES)
router.use(protect, (req, res, next) => {
  if (!canViewReports(req.user)) {
    sendResponse(res, 403, false, REPORT_FORBIDDEN_MSG);
    return;
  }
  next();
});

router.get('/status', asyncHandler(c.getStatusReport));
router.get('/expected-revenue', asyncHandler(c.getExpectedRevenueReport));
router.get('/actual-revenue', asyncHandler(c.getActualRevenueReport));

export default router;
