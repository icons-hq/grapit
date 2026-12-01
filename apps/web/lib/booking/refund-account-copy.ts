import type { SupportedLocale } from '@grabit/shared';

export const refundAccountCopy = {
  ko: { title: '환불계좌 확인이 필요합니다', info: '은행에서 기존 환불계좌를 확인할 수 없었습니다. 본인 명의의 계좌를 입력하면 처음 신청한 금액으로 환불을 이어갑니다.',
    amount: '환불 예정 금액', bank: '은행', choose: '은행 선택', number: '계좌번호', repeat: '계좌번호 다시 입력', holder: '예금주명',
    submit: '계좌 정정하고 환불 재개', sending: '접수 중…', done: '정정한 환불계좌를 접수했습니다.', mismatch: '두 계좌번호가 일치하는지 확인해 주세요.',
    invalid: '은행, 계좌번호, 예금주명을 다시 확인해 주세요.', duplicate: '이전에 거절된 계좌 정보와 같습니다. 입력 내용을 확인해 주세요.',
    owner: '결제 당시 구매자 또는 실제 입금자 명의의 계좌를 입력해 주세요.', retry: '계좌를 접수하지 못했습니다. 환불 상태를 확인한 뒤 다시 시도해 주세요.' },
  en: { title: 'Check your refund account', info: 'The bank could not verify your previous account. Enter an account in your name to resume the refund for the original amount.',
    amount: 'Refund amount', bank: 'Bank', choose: 'Select a bank', number: 'Account number', repeat: 'Confirm account number', holder: 'Account holder',
    submit: 'Update account and resume refund', sending: 'Submitting…', done: 'Your updated refund account was received.', mismatch: 'The account numbers must match.',
    invalid: 'Check the bank, account number and account holder.', duplicate: 'These details match the previously rejected account. Check your entries.',
    owner: 'Enter an account in the name of the original buyer or depositor.', retry: 'We could not accept these details. Check the refund status and try again.' },
  th: { title: 'กรุณาตรวจสอบบัญชีรับเงินคืน', info: 'ธนาคารไม่สามารถยืนยันบัญชีเดิมได้ กรุณากรอกบัญชีในชื่อของคุณเพื่อรับเงินคืนตามยอดเดิม',
    amount: 'จำนวนเงินคืน', bank: 'ธนาคาร', choose: 'เลือกธนาคาร', number: 'เลขบัญชี', repeat: 'ยืนยันเลขบัญชี', holder: 'ชื่อเจ้าของบัญชี',
    submit: 'แก้ไขบัญชีและดำเนินการคืนเงิน', sending: 'กำลังส่ง…', done: 'ได้รับข้อมูลบัญชีใหม่แล้ว', mismatch: 'เลขบัญชีทั้งสองช่องต้องตรงกัน',
    invalid: 'กรุณาตรวจสอบธนาคาร เลขบัญชี และชื่อเจ้าของบัญชี', duplicate: 'ข้อมูลตรงกับบัญชีที่ถูกปฏิเสธก่อนหน้านี้ กรุณาตรวจสอบอีกครั้ง',
    owner: 'กรุณาใช้บัญชีในชื่อของผู้ซื้อหรือผู้ฝากเงินเดิม', retry: 'บันทึกไม่สำเร็จ กรุณาตรวจสอบสถานะการคืนเงินและลองอีกครั้ง' },
  'zh-CN': { title: '请核对退款账户', info: '银行未能核实原退款账户。请填写您本人名下的账户，我们将按原申请金额继续退款。',
    amount: '退款金额', bank: '银行', choose: '选择银行', number: '银行账号', repeat: '再次输入账号', holder: '账户持有人姓名',
    submit: '更新账户并继续退款', sending: '正在提交…', done: '已收到更新的退款账户。', mismatch: '请确认两次输入的账号相同。',
    invalid: '请检查银行、账号和账户持有人姓名。', duplicate: '信息与此前被拒的账户相同，请重新核对。', owner: '请填写原购买人或实际汇款人名下的账户。', retry: '提交失败，请核对退款状态后重试。' },
};
export function refundAccountAction(locale: SupportedLocale) {
  return { ko: '환불계좌 정정', en: 'Update refund account', th: 'แก้ไขบัญชีรับเงินคืน', 'zh-CN': '更正退款账户' }[locale];
}
