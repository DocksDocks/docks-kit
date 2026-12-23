import { verifiedReceipts } from "./dispositionRecords";
import type { ReceiptCandidate } from "./reviews";

export function boundReceipt(
  receipts: ReadonlyArray<ReceiptCandidate>,
  id: string,
): ReceiptCandidate | undefined {
  return verifiedReceipts(
    receipts,
    id,
    (receipt) => `the receipt ${receipt.comment.fullDatabaseId} of the pending response ${id}`,
    (count) => `the pending response ${id} has receipts for ${count} follow-up issues`,
  ).first;
}
