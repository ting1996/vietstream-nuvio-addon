'use strict';

const { normTitle } = require('./utils');

const SPECIAL_GENRES = {
  'Lồng Tiếng': { kind: 'lang', value: 'long-tieng' },
  'Phim Việt': { kind: 'country', value: 'viet-nam' }
};

const GENRE_MAP = {
  'Hành Động': 'hanh-dong',
  'Phiêu Lưu': 'phieu-luu',
  'Hài Hước': 'hai-huoc',
  'Cổ Trang': 'co-trang',
  'Tâm Lý': 'tam-ly',
  'Hình Sự': 'hinh-su',
  'Chiến Tranh': 'chien-tranh',
  'Võ Thuật': 'vo-thuat',
  'Viễn Tưởng': 'vien-tuong',
  'Khoa Học Viễn Tưởng': 'khoa-hoc-vien-tuong',
  'Kinh Dị': 'kinh-di',
  'Âm Nhạc': 'am-nhac',
  'Thần Thoại': 'than-thoai',
  'Tài Liệu': 'tai-lieu',
  'Gia Đình': 'gia-dinh',
  'Chính Kịch': 'chinh-kich',
  'Bí Ẩn': 'bi-an',
  'Học Đường': 'hoc-duong',
  'Kinh Điển': 'kinh-dien',
  'Tình Cảm': 'tinh-cam',
  'Hoạt Hình': 'hoat-hinh',
  'Thể Thao': 'the-thao'
};

const GENRES = [...Object.keys(SPECIAL_GENRES), ...Object.keys(GENRE_MAP)];

function genreSlug(genre) {
  if (!genre) return '';
  if (Object.prototype.hasOwnProperty.call(GENRE_MAP, genre)) return GENRE_MAP[genre];
  return normTitle(genre).replace(/\s+/g, '-');
}

function parseGenreFilter(genre) {
  if (!genre) return null;
  if (Object.prototype.hasOwnProperty.call(SPECIAL_GENRES, genre)) {
    return SPECIAL_GENRES[genre];
  }
  const n = normTitle(genre);
  if (n === 'long tieng') return { kind: 'lang', value: 'long-tieng' };
  if (n === 'phim viet' || n === 'viet nam') return { kind: 'country', value: 'viet-nam' };
  return { kind: 'category', value: genreSlug(genre) };
}

module.exports = { SPECIAL_GENRES, GENRE_MAP, GENRES, genreSlug, parseGenreFilter };
