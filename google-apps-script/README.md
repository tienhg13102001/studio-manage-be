# Google Apps Script — Folder Drive & Sheet khi tạo lịch

Web App nhận webhook từ backend: mỗi khi tạo lịch chụp, BE gọi tới đây để tạo
folder Drive cho bộ ảnh và ghi 1 dòng vào Google Sheet quản lý nội bộ.

Cấu trúc theo **mùa (season)**:
- Drive: `<folder gốc>/<Tên mùa>/<YYYY/MM/DD - Lớp Trường - Địa điểm>` — folder mùa và
  folder bộ ảnh đều được **tìm-hoặc-tạo**: nếu đã tồn tại thì dùng lại link cũ,
  không tạo trùng.
- Sheet: mỗi mùa là 1 tab riêng (tên tab = tên mùa), tự tạo nếu chưa có. Mỗi lịch
  ghi 1 dòng định danh theo `scheduleId`: **đã có thì cập nhật dòng đó**, chưa có
  thì thêm dòng mới (không nhân bản).
- Folder ảnh thuộc về **lớp** (`Customer.driveFolderUrl/Id`): backend gửi `folderId` đã lưu
  trên lớp → script dùng lại folder đó (không tạo folder mới cho lịch chụp thứ 2).
- `action: 'folder'`: chỉ tìm/tạo folder cho lớp chưa có lịch chụp (nút "Tạo folder" ở chi
  tiết lớp) — không ghi Sheet. Response có `action: 'folder'` + `scriptVersion`; backend từ chối
  ("Script folder chưa cập nhật") nếu thiếu → **deploy Code.gs bản mới TRƯỚC backend**.
- Xoá lịch (`action: 'delete'`): **xoá dòng** tương ứng trong Sheet (theo `scheduleId`). Folder
  của lớp không bị xoá (backend không gửi `folderId`).

## Thiết lập

1. Mở https://script.google.com → **New project**.
2. Dán toàn bộ nội dung [`Code.gs`](./Code.gs) vào, lưu lại.
3. **Project Settings → Script Properties**, thêm:
   | Key | Giá trị |
   |-----|---------|
   | `SECRET` | chuỗi bí mật bất kỳ (trùng `GAS_WEBHOOK_SECRET` trong backend `.env`) |
   | `ROOT_FOLDER_ID` | ID folder gốc trên Drive (chứa các folder theo mùa) |
   | `SHEET_ID` | ID Google Sheet quản lý (lấy từ URL sheet) |
4. **Deploy → New deployment → Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Authorize quyền truy cập Drive + Sheets khi được hỏi.
5. Copy **Web app URL** → dán vào backend `.env`:
   ```
   GAS_WEBHOOK_URL=<web app url>
   GAS_WEBHOOK_SECRET=<đúng chuỗi SECRET ở bước 3>
   ```

> Mỗi lần sửa `Code.gs` phải **Deploy → Manage deployments → New version** thì
> thay đổi mới có hiệu lực (URL giữ nguyên).

## Lấy ID

- **Folder ID**: mở folder trên Drive, URL dạng `drive.google.com/drive/folders/<FOLDER_ID>`.
- **Sheet ID**: mở Sheet, URL dạng `docs.google.com/spreadsheets/d/<SHEET_ID>/edit`.

## Cột trong Sheet

`Ngày tạo | Trường | Lớp | Ngày chụp | Giờ | Địa điểm | Thợ chính | Thợ phụ | Link folder | Trạng thái | Link hợp đồng | scheduleId`

Mỗi mùa là 1 tab riêng; header tự tạo ở dòng đầu của tab khi tab còn trống.

## Kiểm thử nhanh

Backend bỏ qua tích hợp này nếu `GAS_WEBHOOK_URL` rỗng (không lỗi). Sau khi cấu
hình, tạo 1 lịch chụp và kiểm tra: folder mới xuất hiện trong Drive, 1 dòng mới
trong Sheet, và field `driveFolderUrl` của lớp được cập nhật (nếu lớp chưa có folder).

## Đổi tên folder cũ sang dạng năm/tháng/ngày

Folder tạo trước đây có tên dạng `24/1/2027 - ...`. Dán [`RenameFolders.gs`](./RenameFolders.gs)
thành 1 file mới trong cùng project, chạy `previewRenameFolders` để xem danh sách (không đổi gì),
rồi chạy `renameFolders` để đổi thật thành `2027/01/24 - ...`. ID/link folder giữ nguyên.
