/**
 * Chạy 1 lần: đổi tên các folder bộ ảnh đã tạo từ dạng "ngày/tháng/năm - ..." sang
 * "năm/tháng/ngày - ..." (giống Code.gs mới), ví dụ:
 *   "24/1/2027 - 12C4 THPT Lê Hồng Phong" → "2027/01/24 - 12C4 THPT Lê Hồng Phong"
 *
 * Phạm vi: <ROOT_FOLDER_ID>/<folder mùa>/<folder bộ ảnh> (chỉ đổi folder bộ ảnh, folder
 * không bắt đầu bằng ngày như "12 Lý - Thảo" được giữ nguyên). Link/ID folder không đổi nên
 * link đã lưu trên lớp và trong Sheet vẫn dùng được.
 *
 * Cách dùng (trong cùng project Apps Script với Code.gs — dùng chung Script Property
 * ROOT_FOLDER_ID):
 *   1. Chọn hàm previewRenameFolders → Run → xem log (View → Logs / Execution log):
 *      chỉ liệt kê, KHÔNG đổi tên gì.
 *   2. Thấy đúng → chọn hàm renameFolders → Run để đổi tên thật.
 * Chạy lại nhiều lần cũng an toàn: folder đã ở dạng mới sẽ bị bỏ qua.
 */

function previewRenameFolders() {
  _renameDateFolders(false);
}

function renameFolders() {
  _renameDateFolders(true);
}

function _renameDateFolders(apply) {
  var rootId = PropertiesService.getScriptProperties().getProperty('ROOT_FOLDER_ID');
  if (!rootId) throw new Error('Thiếu Script Property ROOT_FOLDER_ID');

  var root = DriveApp.getFolderById(rootId);
  var seasons = root.getFolders();
  var renamed = 0;
  var skipped = 0;

  while (seasons.hasNext()) {
    var season = seasons.next();
    var folders = season.getFolders();
    while (folders.hasNext()) {
      var folder = folders.next();
      var oldName = folder.getName();
      var newName = _renameDmyPrefix(oldName);
      if (!newName) {
        skipped++;
        continue;
      }
      Logger.log((apply ? 'Đổi: ' : 'Sẽ đổi: ') + season.getName() + ' / "' + oldName + '" → "' + newName + '"');
      if (apply) folder.setName(newName);
      renamed++;
    }
  }

  Logger.log(
    (apply ? 'Đã đổi tên ' : 'Sẽ đổi tên ') + renamed + ' folder; bỏ qua ' + skipped + ' folder không bắt đầu bằng ngày/tháng/năm.',
  );
}

// "24/1/2027 - abc" → "2027/01/24 - abc"; không bắt đầu bằng d/M/yyyy → null.
function _renameDmyPrefix(name) {
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?=\s|$)/.exec(name);
  if (!m) return null;
  var ymd = m[3] + '/' + ('0' + m[2]).slice(-2) + '/' + ('0' + m[1]).slice(-2);
  return ymd + name.slice(m[0].length);
}
