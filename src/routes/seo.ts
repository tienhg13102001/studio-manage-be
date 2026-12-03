import fs from 'fs';
import path from 'path';
import { Router, Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import Customer from '../models/Customer';
import Schedule from '../models/Schedule';
import { findPreferredScheduleId } from '../services/scheduleService';
import { buildFormSeoMeta, injectSeoMeta, resolveOrigin } from '../utils/seoHtml';

const router = Router();

const HTML_CANDIDATES = [
  '/frontend/html/index.html',
  path.resolve(__dirname, '../../../frontend/dist/index.html'),
  path.resolve(__dirname, '../../../frontend/index.html'),
];

let cachedHtml: { filePath: string; mtimeMs: number; content: string } | null = null;

/** Load built frontend index.html, invalidating cache when file path or mtime changes. */
const loadIndexHtml = async (): Promise<string | null> => {
  for (const filePath of HTML_CANDIDATES) {
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) continue;
      if (cachedHtml && cachedHtml.filePath === filePath && cachedHtml.mtimeMs === stat.mtimeMs) {
        return cachedHtml.content;
      }
      const content = await fs.promises.readFile(filePath, 'utf8');
      cachedHtml = { filePath, mtimeMs: stat.mtimeMs, content };
      return content;
    } catch {
      // Candidate not present; check next path
    }
  }
  return null;
};

router.get('/:customer', async (req: Request, res: Response): Promise<void> => {
  const templateHtml = await loadIndexHtml();
  if (!templateHtml) {
    res.status(503).send('Frontend HTML unavailable');
    return;
  }

  const customerId = req.params.customer;
  let className: string | undefined;
  let schoolName: string | undefined;
  let shootDate: Date | null = null;
  let packageName: string | null = null;

  if (isValidObjectId(customerId)) {
    try {
      const customer = await Customer.findById(customerId)
        .select('className schoolId')
        .populate<{ schoolId?: { name?: string } | null }>('schoolId', 'name')
        .lean();

      if (customer) {
        className = customer.className;
        schoolName = customer.schoolId?.name;

        const scheduleId = await findPreferredScheduleId(customerId);
        if (scheduleId) {
          const schedule = await Schedule.findById(scheduleId)
            .select('shootDate package')
            .populate<{ package?: { name?: string } | null }>('package', 'name')
            .lean();
          if (schedule) {
            shootDate = schedule.shootDate ? new Date(schedule.shootDate) : null;
            packageName = schedule.package?.name ?? null;
          }
        }
      }
    } catch (error) {
      console.error('[SEO] Không tải được thông tin lớp cho /form:', error);
    }
  }

  const metaBlock = buildFormSeoMeta({
    origin: resolveOrigin(req),
    customerId,
    className,
    schoolName,
    shootDate,
    packageName,
  });

  const html = injectSeoMeta(templateHtml, metaBlock);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).send(html);
});

export default router;
