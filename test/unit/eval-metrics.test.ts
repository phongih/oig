import { describe, expect, it } from 'vitest';
import { itemVerdict, prf, score, scoreDuplicates } from '../../src/core/eval/metrics.js';
import type { EvalLabel, EvalPrediction } from '../../src/core/types.js';

const L = (x: Partial<EvalLabel>): EvalLabel => ({ relevant: true, entity: null, topics: [], sentiment: null, ...x });
const P = (x: Partial<EvalPrediction>): EvalPrediction => ({ relevant: true, entity: null, topics: [], sentiment: null, ...x });

describe('evaluation metrics', () => {
  it('prf handles empty and zero-hit cases', () => {
    expect(prf(0, 0, 0)).toMatchObject({ precision: null, recall: null, f1: null });
    expect(prf(0, 2, 1).f1).toBe(0);
    expect(prf(3, 1, 2)).toMatchObject({ precision: 0.75, recall: 0.6 });
    expect(prf(3, 1, 2).f1).toBeCloseTo(2 / 3, 5);
  });

  it('scores relevance on all items, the rest only where both say relevant; skips unsure', () => {
    const m = score([
      { id: '1', label: L({ entity: 'ssis', topics: ['tuition', 'admissions'], sentiment: 'neutral' }), prediction: P({ entity: 'ssis', topics: ['tuition'], sentiment: 'neutral' }) },
      { id: '2', label: L({ entity: 'ais', topics: ['facilities'] }), prediction: P({ entity: 'market', topics: ['facilities', 'teachers'] }) },
      { id: '3', label: L({ relevant: false }), prediction: P({ entity: 'ssis', topics: ['tuition'] }) },
      { id: '4', label: L({ entity: 'ssis', topics: ['tuition'] }), prediction: P({ relevant: false }) },
      { id: '5', label: L({ relevant: false }), prediction: P({ relevant: false }) },
      { id: '6', label: L({ unsure: true }), prediction: P({ relevant: false }) },
    ]);
    expect(m.labelled).toBe(5);
    expect(m.relevance).toMatchObject({ tp: 2, fp: 1, fn: 1, accuracy: 3 / 5 });
    expect(m.entity).toMatchObject({ accuracy: 0.5, n: 2 });
    expect(m.entity.confusions).toEqual([{ label: 'ais', predicted: 'market', count: 1 }]);
    // topics over items 1 and 2: tp tuition, facilities; fp teachers; fn admissions
    expect(m.topics.micro).toMatchObject({ tp: 2, fp: 1, fn: 1 });
    expect(m.topics.perTopic.admissions!.recall).toBe(0);
    expect(m.sentiment).toEqual({ accuracy: 1, n: 1 });
  });

  it('scores duplicate detection pairwise against event tags', () => {
    const base = 'Trường quốc tế Nam Sài Gòn công bố học phí năm học 2027 tăng 5% cho tất cả các khối lớp từ mầm non đến lớp 12, hạn đăng ký giữ chỗ là ngày 15 tháng 3, phụ huynh có thể đóng theo học kỳ hoặc theo năm';
    const d = scoreDuplicates([
      { id: 'a', text: base, event: 'hp-2027' },
      { id: 'b', text: base + ' theo thông báo', event: 'hp-2027' },
      { id: 'c', text: 'Một bài hoàn toàn khác về sân vận động mới và hồ bơi trong nhà vừa khánh thành tại cơ sở quận 7 với sức chứa hàng nghìn học sinh và nhiều câu lạc bộ thể thao', event: 'hp-2027' },
      { id: 'd', text: 'Tin không liên quan về tuyển dụng giáo viên tiếng Anh bản ngữ cho năm học mới với mức lương cạnh tranh và chế độ nhà ở cùng bảo hiểm sức khỏe quốc tế đầy đủ' },
    ]);
    expect(d.tp).toBe(1);   // a–b
    expect(d.fn).toBe(2);   // a–c, b–c: same story, rewritten → missed by simhash
    expect(d.fp).toBe(0);
    expect(d.events).toBe(1);
  });

  it('itemVerdict reports per-item correctness', () => {
    expect(itemVerdict(L({ relevant: false }), P({}))).toEqual({ relevance: false, entity: null, topics: null });
    expect(itemVerdict(L({ entity: 'x', topics: ['a', 'b'] }), P({ entity: 'x', topics: ['a'] }))).toEqual({ relevance: true, entity: true, topics: 0.5 });
  });
});
