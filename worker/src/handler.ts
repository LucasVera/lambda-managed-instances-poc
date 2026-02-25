import type { SQSHandler, SQSBatchResponse } from 'aws-lambda'

let isColdStart = true

export const handler: SQSHandler = async (event, context): Promise<SQSBatchResponse> => {
  const started = Date.now()
  const failures: SQSBatchResponse['batchItemFailures'] = []

  console.log('invocation_summary', {
    isColdStart,
    recordCount: event.Records.length,
    tookMs: Date.now() - started,
  })

  isColdStart = false
  return { batchItemFailures: failures }
}
