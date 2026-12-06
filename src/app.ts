// Nạp env trước mọi import khác (.env.local → .env)
import './config/loadEnv';
import cors from 'cors';
import express from 'express';
import connectDB from './config/db';
import authRoutes from './routes/auth';
import categoryRoutes from './routes/categories';
import costumeRoutes from './routes/costumes';
import costumeTypeRoutes from './routes/costumeTypes';
import equipmentRoutes from './routes/equipment';
import equipmentTypeRoutes from './routes/equipmentTypes';
import customerRoutes from './routes/customers';
import feedbackRoutes from './routes/feedbacks';
import packageRoutes from './routes/packages';
import publicRoutes from './routes/public';
import scheduleRoutes from './routes/schedules';
import studentRoutes from './routes/students';
import transactionRoutes from './routes/transactions';
import userRoutes from './routes/users';
import externalPhotographerRoutes from './routes/externalPhotographers';
import telegramRoutes from './routes/telegram';
import seasonController from './routes/season';
import dashboardRoutes from './routes/dashboard';
import profitScenarioRoutes from './routes/profitScenarios';
import reportRoutes from './routes/reports';
import seoRoutes from './routes/seo';
import { normalizeScheduleStatus } from './utils/normalizeScheduleStatus';
import { migrateSchoolsOnStartup } from './utils/migrateSchools';
import { migrateContractsOnStartup } from './utils/migrateContractsToCustomer';
import schoolRoutes from './routes/schools';

const app = express();

const corsOrigin = process.env.CORS_ORIGIN;
app.use(cors(corsOrigin ? { origin: corsOrigin.split(','), credentials: true } : undefined));
// Parser chung (100kb) bỏ qua /api/equipment: router thiết bị tự parse body tới 3mb (ảnh data URL)
// sau khi đã xác thực, để request chưa đăng nhập không được parse body lớn.
const jsonParser = express.json();
const EQUIPMENT_PATH = /^\/api\/equipment(\/|$)/;
app.use((req, res, next) => (EQUIPMENT_PATH.test(req.path) ? next() : jsonParser(req, res, next)));

app.use('/api/auth', authRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/schools', schoolRoutes);
app.use('/api/schedules', scheduleRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/users', userRoutes);
app.use('/api/external-photographers', externalPhotographerRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/packages', packageRoutes);
app.use('/api/costumes', costumeRoutes);
app.use('/api/costume-types', costumeTypeRoutes);
app.use('/api/equipment', equipmentRoutes);
app.use('/api/equipment-types', equipmentTypeRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/feedbacks', feedbackRoutes);
app.use('/api/telegram', telegramRoutes);
app.use('/api/seasons', seasonController);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/profit-scenarios', profitScenarioRoutes);
app.use('/api/reports', reportRoutes);
app.use('/form', seoRoutes);

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// Global error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err.stack);
  res.status(500).json({ message: 'Internal server error' });
});

const PORT = Number(process.env.PORT) || 5000;

connectDB().then(async () => {
  await normalizeScheduleStatus();
  await migrateSchoolsOnStartup();
  await migrateContractsOnStartup();
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
});

export default app;
