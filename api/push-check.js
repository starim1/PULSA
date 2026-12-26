// 15분마다 실행되는 알림 확인. 비공개 예약 함수라 외부에서 호출할 수 없다 (vercel.json의 schedules 참고)
import { handleSchedule } from '@vercel/schedules';
import { runChecks } from '../lib/push.js';

export const POST = handleSchedule(async meta => {
  // 장애 뒤에 밀린 실행이 한꺼번에 오면 오래된 것은 건너뛴다
  if (Date.now() - meta.scheduledAt.getTime() > 40 * 60000) return;
  console.log('[push-check]', JSON.stringify(await runChecks()));
});
