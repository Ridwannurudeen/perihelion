import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Address, Contract, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli";
import {
  buildReconciliationReport,
  decodeCoverEvent,
  decodeEscrowEvent,
  decodeTokenTransferEvent,
  fromApiEvent,
  LEGAL_OWNERSHIP_NOTICE,
  renderReconciliationJson,
  renderReconciliationMarkdown,
  resolveReconciliationConfig,
  runReconcileCli,
  writeReconciliationReport,
  type ChainPoint,
  type CoverEvent,
  type EscrowEvent,
  type EscrowLoanRead,
  type EventEnvelope,
  type HolderSource,
  type RawHolderRead,
  type RawLoanRead,
  type ReconciliationData,
  type ReconciliationReport,
  type TokenTransferEvent,
} from "../src/reconciliation";

const PASS = "Standalone Network ; February 2017";
const ONE = 10_000_000n;

// Recorded local-network RPC getEvents responses (standalone protocol 30) from
// the running perihelion-local deployment. topics and value stay in base64 XDR
// so the tests exercise the same decoding path as live RPC reads.
const RECORDED_RPC_EVENTS_JSON = `{"cover":[{"type":"contract","ledger":580,"ledgerClosedAt":"2026-12-20T15:59:33Z","contractId":"CA4R2OOEZ5QFYOUZRVH2FTFUWETL3OEOTKBY6SVZTK63OHWB5XKAH2TN","id":"0000002491081035776-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"0c4d92b2c0e5c788cb14f9a345952a7316934c35d18e985506ee5096a9849e45","topic":["AAAADwAAABByZWRlZW1fcmVxdWVzdGVk","AAAAEgAAAAAAAAAAVgn15dnrbLurAdUbfzIRIfo7WEI58LMYNaWxZMtSh4k="],"value":"AAAAEQAAAAEAAAADAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAAAAAAAAAAJTc02AAAAADwAAAAptaW5fcGF5b3V0AAAAAAAKAAAAAAAAAAAAAAAAAAAAAAAAAA8AAAAMcmVhZHlfbGVkZ2VyAAAAAwAARcQ="},{"type":"contract","ledger":587,"ledgerClosedAt":"2026-12-20T15:59:40Z","contractId":"CA4R2OOEZ5QFYOUZRVH2FTFUWETL3OEOTKBY6SVZTK63OHWB5XKAH2TN","id":"0000002521145806848-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"b44029acaac85804560349224f08a334e59fe52bf8e07e051f435d1320bbf457","topic":["AAAADwAAABByZWRlZW1fY2FuY2VsbGVk","AAAAEgAAAAAAAAAAVgn15dnrbLurAdUbfzIRIfo7WEI58LMYNaWxZMtSh4k="],"value":"AAAACgAAAAAAAAAAAAAAAlNzTYA="}],"gated":[{"type":"contract","ledger":236,"ledgerClosedAt":"2026-12-20T15:53:58Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000001013612285952-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"5a28504d2d6857b37ff8a8fdcc27d0f99219001cc4260945d0260095d97aa287","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":242,"ledgerClosedAt":"2026-12-20T15:54:04Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000001039382089728-0000000007","operationIndex":0,"transactionIndex":1,"txHash":"67a596af2821db720310b3e8b81221f0487f06d5d007e7f3e1bfbea492d75693","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":265,"ledgerClosedAt":"2026-12-20T15:54:25Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000001138166337536-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"c2d7089ed61b8871698f96c507b6fa383fae9d80ea02d299eba072cff3bf81c5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":276,"ledgerClosedAt":"2026-12-20T15:54:36Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000001185410977792-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"78cffe43cb0418e79047a70ca2e616f426eaabdfddf5d83c73f6d6e884838e5e","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":576,"ledgerClosedAt":"2026-12-20T15:59:29Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000002473901166592-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"e7c9262f43018e4ebf4d75421f1a41a7fa883159ec4e37bca4e071342a0cbff1","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAGYIg3RHbFkn8k2xiAOIgIKPA0aXrlc5y7m4wItwKY7Xg==","AAAAEgAAAAE5HTnEz2BcOpmNT6LMtLEmvbiOmoOPSrmavbcewe3UAw==","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":606,"ledgerClosedAt":"2026-12-20T15:59:57Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000002602750185472-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"303944e7aa924d8842a116c1b0998ed1d1a2c570d51b690279d6ac50d2ff13e8","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEuygX/UfdjPseuRuMZ1KKoQWgrrGyFePv+W91m1BLrlQ==","AAAAEgAAAAE5HTnEz2BcOpmNT6LMtLEmvbiOmoOPSrmavbcewe3UAw==","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":678,"ledgerClosedAt":"2026-12-20T16:01:05Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000002911987830784-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"cfd20aec34c020efbb19fd3882e2786163edb8033dae131b6a8fae4bbe1ac97f","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAAIDHsaUQy9iL7K7okKVihxfKTVCqAfGR0R9X+F/32Vq4=","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAAvrwgA="},{"type":"contract","ledger":681,"ledgerClosedAt":"2026-12-20T16:01:08Z","contractId":"CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4","id":"0000002924872732672-0000000007","operationIndex":0,"transactionIndex":1,"txHash":"1e1057aff9f74d8541c0f38bf6f7be914602aac59f646149c28294bbde2cd9b5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAAEgAAAAAAAAAAIDHsaUQy9iL7K7okKVihxfKTVCqAfGR0R9X+F/32Vq4=","AAAADgAAAD5HQVRFRDpHQVdSVkUyWlA0Q1hESU1TRk9DS1JVVExNTzdCRUdWR1pBVkpHQjRSVjROSDYzUTZPNlZKRVFENgAA"],"value":"AAAACgAAAAAAAAAAAAAAAAvrwgA="}],"cash":[{"type":"contract","ledger":231,"ledgerClosedAt":"2026-12-20T15:53:53Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000000992137449472-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"4e412399f6576ef2d3b4f8b1f835988d097cb50903775422613559afc9e10df9","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":236,"ledgerClosedAt":"2026-12-20T15:53:58Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001013612285952-0000000003","operationIndex":0,"transactionIndex":1,"txHash":"5a28504d2d6857b37ff8a8fdcc27d0f99219001cc4260945d0260095d97aa287","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAfqjtQA="},{"type":"contract","ledger":242,"ledgerClosedAt":"2026-12-20T15:54:04Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001039382089728-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"67a596af2821db720310b3e8b81221f0487f06d5d007e7f3e1bfbea492d75693","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAfslaCE="},{"type":"contract","ledger":242,"ledgerClosedAt":"2026-12-20T15:54:04Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001039382089728-0000000003","operationIndex":0,"transactionIndex":1,"txHash":"67a596af2821db720310b3e8b81221f0487f06d5d007e7f3e1bfbea492d75693","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAfslaCE="},{"type":"contract","ledger":242,"ledgerClosedAt":"2026-12-20T15:54:04Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001039382089728-0000000004","operationIndex":0,"transactionIndex":1,"txHash":"67a596af2821db720310b3e8b81221f0487f06d5d007e7f3e1bfbea492d75693","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAACBsw8="},{"type":"contract","ledger":242,"ledgerClosedAt":"2026-12-20T15:54:04Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001039382089728-0000000005","operationIndex":0,"transactionIndex":1,"txHash":"67a596af2821db720310b3e8b81221f0487f06d5d007e7f3e1bfbea492d75693","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAACBsw8="},{"type":"contract","ledger":248,"ledgerClosedAt":"2026-12-20T15:54:09Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001065151893504-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"f60261b63a69f53799d08d2e36a42b402561b8c1278fefef1da2212e8e05ad73","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAGMTi+5FwQFKP+5Sit9yTCv47Jpu8l/Er92dfHb3nrVyg==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":251,"ledgerClosedAt":"2026-12-20T15:54:11Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001078036795392-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"8fb532242793060819ed9c91e45d3144de4df43846027408d4c4f96a9ad1c692","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAAEgAAAAH1EZAoJZjrH9if4F7bZvmaiahGSmqvVztvDjaCV0r5hw==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAASoF8gA="},{"type":"contract","ledger":255,"ledgerClosedAt":"2026-12-20T15:54:15Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001095216664576-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"3c047536a187a8ce576388aed88afc0bf52bc3e57e15f39aea03362603841721","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAH1EZAoJZjrH9if4F7bZvmaiahGSmqvVztvDjaCV0r5hw==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAASoF8gA="},{"type":"contract","ledger":258,"ledgerClosedAt":"2026-12-20T15:54:18Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001108101566464-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"890bbf3487cb7c606c3b41869a30b36e7bf9082e4088dd31c4b230417d00b04c","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":265,"ledgerClosedAt":"2026-12-20T15:54:25Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001138166337536-0000000003","operationIndex":0,"transactionIndex":1,"txHash":"c2d7089ed61b8871698f96c507b6fa383fae9d80ea02d299eba072cff3bf81c5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAfqjtQA="},{"type":"contract","ledger":270,"ledgerClosedAt":"2026-12-20T15:54:30Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001159641174016-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"7f9073f895aff56a8a2b219c410517c9c114a0500095fc966be02efee48d57da","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAhhxGgA="},{"type":"contract","ledger":270,"ledgerClosedAt":"2026-12-20T15:54:30Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001159641174016-0000000003","operationIndex":0,"transactionIndex":1,"txHash":"7f9073f895aff56a8a2b219c410517c9c114a0500095fc966be02efee48d57da","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAhhxGgA="},{"type":"contract","ledger":270,"ledgerClosedAt":"2026-12-20T15:54:30Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001159641174016-0000000004","operationIndex":0,"transactionIndex":1,"txHash":"7f9073f895aff56a8a2b219c410517c9c114a0500095fc966be02efee48d57da","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAB3NZPE="},{"type":"contract","ledger":270,"ledgerClosedAt":"2026-12-20T15:54:30Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001159641174016-0000000005","operationIndex":0,"transactionIndex":1,"txHash":"7f9073f895aff56a8a2b219c410517c9c114a0500095fc966be02efee48d57da","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAB3NZPE="},{"type":"contract","ledger":270,"ledgerClosedAt":"2026-12-20T15:54:30Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000001159641174016-0000000006","operationIndex":0,"transactionIndex":1,"txHash":"7f9073f895aff56a8a2b219c410517c9c114a0500095fc966be02efee48d57da","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAHiBFiTYO1zTiv/9sqGNUjjnpx6E7wdJZJHY3XOrtA8Gg==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":592,"ledgerClosedAt":"2026-12-20T15:59:43Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002542620643328-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"2adda71ad4dcbd9a62f7c57deac41150c60b2e77d94dfcfe606daed3669fde2a","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAGYIg3RHbFkn8k2xiAOIgIKPA0aXrlc5y7m4wItwKY7Xg==","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":670,"ledgerClosedAt":"2026-12-20T16:00:57Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002877628092416-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"af32151f8dc759e8d8d0559b302325ab63cb0646fa24bb8fda8f048e2b2e4007","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAAmyK8p9JL760ijGhIzB3SzIa3cDE4Hflv6vWYAGe3DrA=","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAvrwgA="},{"type":"contract","ledger":678,"ledgerClosedAt":"2026-12-20T16:01:05Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002911987830784-0000000003","operationIndex":0,"transactionIndex":1,"txHash":"cfd20aec34c020efbb19fd3882e2786163edb8033dae131b6a8fae4bbe1ac97f","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAAEgAAAAAAAAAAIDHsaUQy9iL7K7okKVihxfKTVCqAfGR0R9X+F/32Vq4=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAoh/oA="},{"type":"contract","ledger":681,"ledgerClosedAt":"2026-12-20T16:01:08Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002924872732672-0000000000","operationIndex":0,"transactionIndex":1,"txHash":"1e1057aff9f74d8541c0f38bf6f7be914602aac59f646149c28294bbde2cd9b5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAAAAAAAIDHsaUQy9iL7K7okKVihxfKTVCqAfGR0R9X+F/32Vq4=","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAoklpI="},{"type":"contract","ledger":681,"ledgerClosedAt":"2026-12-20T16:01:08Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002924872732672-0000000003","operationIndex":0,"transactionIndex":1,"txHash":"1e1057aff9f74d8541c0f38bf6f7be914602aac59f646149c28294bbde2cd9b5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAoklpI="},{"type":"contract","ledger":681,"ledgerClosedAt":"2026-12-20T16:01:08Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002924872732672-0000000004","operationIndex":0,"transactionIndex":1,"txHash":"1e1057aff9f74d8541c0f38bf6f7be914602aac59f646149c28294bbde2cd9b5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAEy6Eh3/mBvQ3/SuF8YY7rX1eh4s98ufyObmZqnZxzdQw==","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAACmBE="},{"type":"contract","ledger":681,"ledgerClosedAt":"2026-12-20T16:01:08Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002924872732672-0000000005","operationIndex":0,"transactionIndex":1,"txHash":"1e1057aff9f74d8541c0f38bf6f7be914602aac59f646149c28294bbde2cd9b5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAAEgAAAAAAAAAAIDHsaUQy9iL7K7okKVihxfKTVCqAfGR0R9X+F/32Vq4=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAACmBE="},{"type":"contract","ledger":681,"ledgerClosedAt":"2026-12-20T16:01:08Z","contractId":"CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW","id":"0000002924872732672-0000000006","operationIndex":0,"transactionIndex":1,"txHash":"1e1057aff9f74d8541c0f38bf6f7be914602aac59f646149c28294bbde2cd9b5","topic":["AAAADwAAAAh0cmFuc2Zlcg==","AAAAEgAAAAF/qiTZl2NIkIyGmcKOz9LxAAtPaOpHBNmm4NIsrMiqrg==","AAAAEgAAAAAAAAAAmyK8p9JL760ijGhIzB3SzIa3cDE4Hflv6vWYAGe3DrA=","AAAADgAAAD1VU0RDOkdCT0NRWVVKTElSRkpMT0ZRT0pZSDZRMkJPWVlWVVhRM0VMTzZVQTQ0UVM2UDZIVFBaM1NFM1dTAAAA"],"value":"AAAACgAAAAAAAAAAAAAAAAvrwgA="}],"escrow":[{"type":"contract","ledger":242,"ledgerClosedAt":"2026-12-20T15:54:04Z","contractId":"CCGE4L5ZC4CAKKH7XFFCW7OJGCX6HMTJXPEX6EV7OZ27DW66PLK4VGOL","id":"0000001039382089728-0000000006","operationIndex":0,"transactionIndex":1,"txHash":"67a596af2821db720310b3e8b81221f0487f06d5d007e7f3e1bfbea492d75693","topic":["AAAADwAAAAljYXNoX2hlbGQAAAA=","AAAAEgAAAAAAAAAAH+3Vx2f6ozYF63wOYQhhUvo6Yv8/yHO8nNPeU2diaFY="],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":270,"ledgerClosedAt":"2026-12-20T15:54:30Z","contractId":"CDRAIWETMDWXGTRL773MVBRVJDRZ5HD2CO6B2JMSI5RXLTVO2A6BVDDM","id":"0000001159641174016-0000000007","operationIndex":0,"transactionIndex":1,"txHash":"7f9073f895aff56a8a2b219c410517c9c114a0500095fc966be02efee48d57da","topic":["AAAADwAAABNib3Jyb3dlcl9nYXRlZF9oZWxkAA==","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A="],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="},{"type":"contract","ledger":276,"ledgerClosedAt":"2026-12-20T15:54:36Z","contractId":"CDRAIWETMDWXGTRL773MVBRVJDRZ5HD2CO6B2JMSI5RXLTVO2A6BVDDM","id":"0000001185410977792-0000000001","operationIndex":0,"transactionIndex":1,"txHash":"78cffe43cb0418e79047a70ca2e616f426eaabdfddf5d83c73f6d6e884838e5e","topic":["AAAADwAAAA9nYXRlZF93aXRoZHJhd24A","AAAAEgAAAAAAAAAA4GeckFL4SrdA4nNprzl/Y6pmEddURPeAFBBFXu/aY1A="],"value":"AAAACgAAAAAAAAAAAAAAAlQL5AA="}]}`;

interface RecordedRpcEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  operationIndex: number;
  transactionIndex: number;
  txHash: string;
  topic: string[];
  value: string;
}

type RecordedFixture = {
  cover: RecordedRpcEvent[];
  gated: RecordedRpcEvent[];
  cash: RecordedRpcEvent[];
  escrow: RecordedRpcEvent[];
};

const RECORDED = JSON.parse(RECORDED_RPC_EVENTS_JSON) as RecordedFixture;

// Contract and participant IDs from the recorded local deployment and events.
const COVER = "CA4R2OOEZ5QFYOUZRVH2FTFUWETL3OEOTKBY6SVZTK63OHWB5XKAH2TN";
const POOL = "CAZOQSDX7ZQG6Q372K4F6GDDXLL5L2DYWPPS47ZDTOMZVJ3HDTOUH3OA";
const GATED = "CBD7S4RCSPXGUI3X6MEM555UDZIJLFVXAVKTQSIYH75HHSFRK5KLLQI4";
const NOTE = "CCTNSSKQO5HSE4N5NDGXHTBPRIYXNGBPAJHSYAAUXJZYP52KKCJQCT6F";
const CASH = "CCIJJFG5KFCUJHBPIZAGX62FJUQVVBBQ52WVJ4SBOWYVJTUSA6YJ77TW";
const ESCROW_REPAID =
  "CB72UJGZS5RUREEMQ2M4FDWP2LYQAC2PNDVEOBGZU3QNELFMZCVK47U7";
const BORROWER_REPAID =
  "GAQDD3DJIQZPMIX3FO5CIKKYUHC7FE2UFKAHYZDUI7K74F756ZLK4QHQ";
const BUYER_REPAID =
  "GCNSFPFH2JF67LJCRRUERTA52LGINN3QGE4B36LP5L2ZQADHW4HLA2YQ";
const RECORDED_HOLDER =
  "GBLAT5PF3HVWZO5LAHKRW7ZSCEQ7UO2YII47BMYYGWS3CZGLKKDYT5DQ";
const COVER_ORPHAN_INFLOW_ESCROW =
  "CCMCEDORDWYWJH6JG3DCADRCAIFDYDI2L24VZZZO43RQELOAUY5V5F6C";
const RECOVERED_BORROWER =
  "GDQGPHEQKL4EVN2A4JZWTLZZP5R2UZQR25KEJ54ACQIEKXXP3JRVBMDN";

function envFromRecorded(raw: RecordedRpcEvent): EventEnvelope {
  return {
    id: raw.id,
    contractId: raw.contractId,
    ledger: raw.ledger,
    closedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
    transactionIndex: raw.transactionIndex,
    operationIndex: raw.operationIndex,
    topic: raw.topic.map((entry) => xdr.ScVal.fromXDR(entry, "base64")),
    value: xdr.ScVal.fromXDR(raw.value, "base64"),
  };
}

function decodeRecordedTransfers(
  raws: readonly RecordedRpcEvent[],
  token: string,
): TokenTransferEvent[] {
  return raws
    .map((raw) => decodeTokenTransferEvent(envFromRecorded(raw), token))
    .filter((event): event is TokenTransferEvent => event !== null);
}

function decodeRecordedCover(raws: readonly RecordedRpcEvent[]): CoverEvent[] {
  return raws
    .map((raw) => decodeCoverEvent(envFromRecorded(raw), COVER))
    .filter((event): event is CoverEvent => event !== null);
}

function decodeRecordedEscrow(raws: readonly RecordedRpcEvent[]): EscrowEvent[] {
  return raws
    .map((raw) => decodeEscrowEvent(envFromRecorded(raw), raw.contractId))
    .filter((event): event is EscrowEvent => event !== null);
}

const RECORDED_GATED_TRANSFERS = decodeRecordedTransfers(RECORDED.gated, GATED);
const RECORDED_CASH_TRANSFERS = decodeRecordedTransfers(RECORDED.cash, CASH);
const RECORDED_COVER_EVENTS = decodeRecordedCover(RECORDED.cover);
const RECORDED_ESCROW_EVENTS = decodeRecordedEscrow(RECORDED.escrow);

function account(seed: number): string {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey();
}

function escrowAddressForCounter(_cover: string, index: number, _passphrase: string): string {
  return Address.contract(Buffer.alloc(32, index + 1)).toString();
}

function point(ledger: number, closedAt: string): ChainPoint {
  const unixSeconds = Math.floor(Date.parse(closedAt) / 1000);
  return {
    ledger,
    closedAt: new Date(unixSeconds * 1000).toISOString(),
    unixSeconds,
  };
}

function deterministicHash(label: string): string {
  const seed = Buffer.from(label.padEnd(32, "0").slice(0, 32), "utf8").toString("hex");
  return seed.repeat(2).slice(0, 64);
}

function envelope(params: {
  ledger: number;
  closedAt: string;
  contractId: string;
  txHash?: string;
  topics: xdr.ScVal[];
  value: xdr.ScVal;
  transactionIndex?: number;
  operationIndex?: number;
  id?: string;
}): EventEnvelope {
  return {
    id:
      params.id ??
      `${params.ledger.toString().padStart(10, "0")}-000000000${params.operationIndex ?? 0}`,
    contractId: params.contractId,
    ledger: params.ledger,
    closedAt: params.closedAt,
    txHash: params.txHash ?? deterministicHash(`tx-${params.ledger}`),
    transactionIndex: params.transactionIndex ?? 0,
    operationIndex: params.operationIndex ?? 0,
    topic: params.topics,
    value: params.value,
  };
}

function transferEnvelope(params: {
  token: string;
  asset: string;
  ledger: number;
  closedAt: string;
  from: string;
  to: string;
  amount: bigint;
  txHash?: string;
  transactionIndex?: number;
  operationIndex?: number;
}): EventEnvelope {
  return envelope({
    ledger: params.ledger,
    closedAt: params.closedAt,
    contractId: params.token,
    txHash: params.txHash,
    transactionIndex: params.transactionIndex,
    operationIndex: params.operationIndex,
    topics: [
      xdr.ScVal.scvSymbol("transfer"),
      new Address(params.from).toScVal(),
      new Address(params.to).toScVal(),
      xdr.ScVal.scvString(params.asset),
    ],
    value: nativeToScVal(params.amount, { type: "i128" }),
  });
}

function escrowHeldEnvelope(params: {
  escrow: string;
  name: "gated_held" | "cash_held" | "borrower_gated_held" | "gated_withdrawn";
  account: string;
  amount: bigint;
  ledger: number;
  closedAt: string;
  txHash?: string;
}): EventEnvelope {
  return envelope({
    ledger: params.ledger,
    closedAt: params.closedAt,
    contractId: params.escrow,
    txHash: params.txHash,
    topics: [
      xdr.ScVal.scvSymbol(params.name),
      new Address(params.account).toScVal(),
    ],
    value: nativeToScVal(params.amount, { type: "i128" }),
  });
}

function coverRequestedEnvelope(params: {
  holder: string;
  amount: bigint;
  minPayout: bigint;
  readyLedger: number;
  ledger: number;
  closedAt: string;
  txHash?: string;
}): EventEnvelope {
  return envelope({
    ledger: params.ledger,
    closedAt: params.closedAt,
    contractId: COVER,
    txHash: params.txHash,
    topics: [
      xdr.ScVal.scvSymbol("redeem_requested"),
      new Address(params.holder).toScVal(),
    ],
    value: nativeToScVal(
      {
        amount: params.amount,
        min_payout: params.minPayout,
        ready_ledger: params.readyLedger,
      },
      {
        type: {
          amount: ["symbol", "i128"],
          min_payout: ["symbol", "i128"],
          ready_ledger: ["symbol", "u32"],
        },
      },
    ),
  });
}

function coverOutcomeEnvelope(params: {
  name: "redeem_completed" | "redeem_cancelled";
  holder: string;
  amount: bigint;
  ledger: number;
  closedAt: string;
  txHash?: string;
}): EventEnvelope {
  return envelope({
    ledger: params.ledger,
    closedAt: params.closedAt,
    contractId: COVER,
    txHash: params.txHash,
    topics: [
      xdr.ScVal.scvSymbol(params.name),
      new Address(params.holder).toScVal(),
    ],
    value: nativeToScVal(params.amount, { type: "i128" }),
  });
}

function holderRead(params: {
  address: string;
  sources: HolderSource[];
  gatedAuthorized?: boolean | null;
  gatedBalance?: bigint | null;
  noteBalance?: bigint | null;
  noteRegistered?: boolean;
  noteCollateralTokens?: bigint;
  noteCollateral?: bigint;
  debtTokens?: bigint;
  debt?: bigint;
  blendUnavailable?: string;
}): RawHolderRead {
  const gatedAuthorized =
    params.gatedAuthorized === undefined ? true : params.gatedAuthorized;
  return {
    address: params.address,
    sources: params.sources,
    gatedBalance:
      params.gatedBalance === undefined
        ? { value: 0n, error: null }
        : params.gatedBalance === null
          ? { value: null, error: "gated balance unavailable" }
          : { value: params.gatedBalance, error: null },
    gatedAuthorized:
      gatedAuthorized === null
        ? { value: null, error: "gated authorization unavailable" }
        : { value: gatedAuthorized, error: null },
    noteBalance:
      params.noteBalance === undefined
        ? { value: 0n, error: null }
        : params.noteBalance === null
          ? { value: null, error: "note balance unavailable" }
          : { value: params.noteBalance, error: null },
    noteRegistered: params.noteRegistered ?? false,
    noteRegisteredError: null,
    blend: params.blendUnavailable
      ? { status: "unavailable", error: params.blendUnavailable }
      : {
          status: "ok",
          noteCollateralTokens: params.noteCollateralTokens ?? 0n,
          noteCollateral: params.noteCollateral ?? 0n,
          debtTokens: params.debtTokens ?? 0n,
          debt: params.debt ?? 0n,
        },
  };
}

function loanRead(params: {
  escrow: string;
  borrower: string;
  buyer: string;
  reserve?: bigint;
  collateralAmount?: bigint;
  borrowed?: bigint;
  maturity?: bigint;
  status: EscrowLoanRead["status"];
  outstanding?: bigint;
  borrowerGated?: bigint;
  gatedBalance?: bigint;
  cashBalance?: bigint;
  noteCollateral?: bigint;
  noteDebt?: bigint;
  auctionBlock?: number | null;
  escrowAuthorized?: boolean | null;
  escrowAuthorizedError?: string;
}): RawLoanRead {
  return {
    escrow: params.escrow,
    loan: {
      cover: COVER,
      pool: POOL,
      gated: GATED,
      note: NOTE,
      cash: CASH,
      borrower: params.borrower,
      buyer: params.buyer,
      reserve: params.reserve ?? ONE * 1000n,
      collateralAmount: params.collateralAmount ?? ONE * 1000n,
      borrowed: params.borrowed ?? ONE * 850n,
      maturity: params.maturity ?? 1_800_374_455n,
      status: params.status,
    },
    outstanding: params.outstanding ?? 0n,
    borrowerGated: params.borrowerGated ?? 0n,
    gatedBalance: params.gatedBalance ?? 0n,
    cashBalance: params.cashBalance ?? 0n,
    noteCollateral: params.noteCollateral ?? 0n,
    noteDebt: params.noteDebt ?? 0n,
    auctionBlock: params.auctionBlock ?? null,
    escrowAuthorized:
      params.escrowAuthorized === null
        ? {
            value: null,
            error: params.escrowAuthorizedError ?? "escrow authorization unavailable",
          }
        : { value: params.escrowAuthorized ?? true, error: null },
  };
}

function baseData(overrides: Partial<ReconciliationData> = {}): ReconciliationData {
  const snapshot = overrides.snapshot ?? point(20000, "2026-12-20T16:30:00Z");
  return {
    generatedAt: "2026-12-20T16:30:00.000Z",
    network: "local",
    rpcUrl: "http://localhost:8000/soroban/rpc",
    contracts: { cover: COVER, pool: POOL, gated: GATED, note: NOTE, cash: CASH },
    snapshot,
    collection: {
      startLedger: snapshot.ledger,
      cutoffLedger: snapshot.ledger,
      endLedger: snapshot.ledger,
    },
    health: { oldestLedger: 7, latestLedger: snapshot.ledger },
    eventWarnings: [],
    eventMissingEvidence: [],
    cover: {
      pooledNotes: 0n,
      pooledGated: 0n,
      pendingNotes: 0n,
      gatedBalance: 0n,
      gatedAuthorized: { value: true, error: null },
    },
    loans: [],
    holders: [],
    events: {
      cover: [],
      escrows: [],
      gatedTransfers: [],
      cashTransfers: [],
    },
    pendingRedeemRequests: [],
    ...overrides,
  };
}

function decisionsById(report: ReconciliationReport): Set<string> {
  return new Set(report.issuerDecisions.map((decision) => decision.id));
}

function assertHeaderNotice(report: ReconciliationReport, markdown: string): void {
  expect(report.legalOwnershipNotice).toBe(LEGAL_OWNERSHIP_NOTICE);
  expect(report.legalOwnershipNotice).toMatch(/NEVER infers legal ownership/i);
  expect(markdown).toMatch(/NEVER infer legal ownership from contract balances/);
  expect(markdown.startsWith("# Transfer-agent reconciliation report")).toBe(true);
}

describe("recorded local RPC event fixtures decode", () => {
  it("decodes real cover redeem_requested and redeem_cancelled events", () => {
    expect(RECORDED_COVER_EVENTS).toHaveLength(2);
    const requested = RECORDED_COVER_EVENTS[0];
    if (!requested || requested.kind !== "redeem_requested") {
      throw new Error("expected recorded redeem_requested event");
    }
    expect(requested.holder).toBe(RECORDED_HOLDER);
    expect(requested.amount).toBe(9_990_000_000n);
    expect(requested.minPayout).toBe(0n);
    expect(requested.readyLedger).toBe(17_860);
    expect(requested.event.ledger).toBe(580);
    expect(requested.event.txHash).toBe(
      "0c4d92b2c0e5c788cb14f9a345952a7316934c35d18e985506ee5096a9849e45",
    );
    const cancelled = RECORDED_COVER_EVENTS[1];
    if (!cancelled || cancelled.kind !== "redeem_cancelled") {
      throw new Error("expected recorded redeem_cancelled event");
    }
    expect(cancelled.holder).toBe(RECORDED_HOLDER);
    expect(cancelled.amount).toBe(9_990_000_000n);
    expect(cancelled.event.ledger).toBe(587);
  });

  it("decodes real four-topic SAC transfer events and escrow held events", () => {
    expect(RECORDED_GATED_TRANSFERS.length).toBe(RECORDED.gated.length);
    const deposit = RECORDED_GATED_TRANSFERS.find((event) => event.event.ledger === 236);
    if (!deposit) throw new Error("missing recorded GATED transfer at ledger 236");
    expect(deposit.from).toBe(RECOVERED_BORROWER);
    expect(deposit.to).toBe(
      "CCGE4L5ZC4CAKKH7XFFCW7OJGCX6HMTJXPEX6EV7OZ27DW66PLK4VGOL",
    );
    expect(deposit.amount).toBe(ONE * 1000n);
    expect(deposit.event.topic).toHaveLength(4);
    expect(RECORDED_CASH_TRANSFERS.length).toBeGreaterThan(0);
    const borrow = RECORDED_CASH_TRANSFERS.find(
      (event) =>
        event.event.ledger === 236 &&
        event.from === POOL &&
        event.to === RECOVERED_BORROWER,
    );
    expect(borrow?.amount).toBe(ONE * 850n);
    const escrowEvents = RECORDED_ESCROW_EVENTS.map((event) => event.kind);
    expect(escrowEvents).toEqual([
      "cash_held",
      "borrower_gated_held",
      "gated_withdrawn",
    ]);
    const deferred = RECORDED_ESCROW_EVENTS.find(
      (event) => event.kind === "borrower_gated_held",
    );
    expect(deferred?.account).toBe(RECOVERED_BORROWER);
    expect(deferred?.amount).toBe(ONE * 1000n);
    expect(deferred?.event.ledger).toBe(270);
  });

  it("converts an SDK-shaped API event without dropping it", () => {
    const raw = RECORDED.cover[0];
    if (!raw) throw new Error("missing recorded cover event");
    const apiEvent: Api.EventResponse = {
      type: "contract",
      ledger: raw.ledger,
      ledgerClosedAt: raw.ledgerClosedAt,
      id: raw.id,
      operationIndex: raw.operationIndex,
      transactionIndex: raw.transactionIndex,
      txHash: raw.txHash,
      topic: raw.topic.map((entry) => xdr.ScVal.fromXDR(entry, "base64")),
      value: xdr.ScVal.fromXDR(raw.value, "base64"),
      contractId: new Contract(raw.contractId),
      inSuccessfulContractCall: true,
    };
    const envelopeFromApi = fromApiEvent(apiEvent);
    expect(envelopeFromApi.ledger).toBe(580);
    expect(envelopeFromApi.contractId).toBe(COVER);
  });
});

describe("reconciliation report scenarios", () => {
  it("reports a repaid loan from recorded RPC responses", () => {
    const data = baseData({
      snapshot: point(20000, "2026-12-20T16:30:00Z"),
      loans: [
        loanRead({
          escrow: ESCROW_REPAID,
          borrower: BORROWER_REPAID,
          buyer: BUYER_REPAID,
          reserve: ONE * 20n,
          collateralAmount: ONE * 20n,
          borrowed: ONE * 17n,
          status: "Settled",
        }),
      ],
      holders: [
        holderRead({
          address: BORROWER_REPAID,
          sources: ["loan_party", "gated_counterparty"],
          gatedAuthorized: true,
          gatedBalance: ONE * 20n,
        }),
        holderRead({
          address: BUYER_REPAID,
          sources: ["loan_party"],
          gatedAuthorized: false,
        }),
      ],
      events: {
        cover: [],
        escrows: RECORDED_ESCROW_EVENTS.filter(
          (event) => event.event.contractId === ESCROW_REPAID,
        ),
        gatedTransfers: RECORDED_GATED_TRANSFERS.filter(
          (event) =>
            event.from === ESCROW_REPAID ||
            event.to === ESCROW_REPAID ||
            event.from === BORROWER_REPAID ||
            event.to === BORROWER_REPAID ||
            event.from === BUYER_REPAID ||
            event.to === BUYER_REPAID,
        ),
        cashTransfers: RECORDED_CASH_TRANSFERS.filter(
          (event) =>
            event.from === ESCROW_REPAID ||
            event.to === ESCROW_REPAID ||
            event.from === BUYER_REPAID ||
            event.to === BUYER_REPAID ||
            (event.from === POOL && event.to === BORROWER_REPAID),
        ),
      },
    });

    const report = buildReconciliationReport(data);
    const loan = report.loans[0];
    if (!loan) throw new Error("missing repaid loan");
    expect(loan.status).toBe("Settled");
    expect(loan.originalHolder).toEqual({
      borrower: BORROWER_REPAID,
      buyer: BUYER_REPAID,
    });
    expect(loan.custody).toEqual({
      escrow: ESCROW_REPAID,
      sharedPool: COVER,
    });
    expect(loan.deposits.collateral.source).toBe("event");
    expect(loan.deposits.collateral.quantity).toBe(ONE * 20n);
    expect(loan.deposits.collateral.point?.ledger).toBe(678);
    expect(loan.deposits.reserve.source).toBe("event");
    expect(loan.deposits.reserve.point?.ledger).toBe(670);
    expect(loan.deposits.borrowProceeds.source).toBe("event");
    expect(loan.deposits.borrowProceeds.point?.ledger).toBe(678);
    expect(loan.escrowCustody.exits).toHaveLength(1);
    const exit = loan.escrowCustody.exits[0];
    if (!exit) throw new Error("missing exit");
    expect(exit.destination).toBe("borrower");
    expect(exit.reason).toBe("borrower_return");
    expect(exit.quantity).toBe(ONE * 20n);
    expect(exit.heldInEscrow?.duration).toEqual({ ledgers: 3, seconds: 3 });
    expect(loan.escrowCustody.flowDifference).toBe(0n);
    expect(loan.escrowCustody.timeInEscrowForRemaining).toBeNull();
    expect(loan.finalDelivery.status).toBe("returned_to_borrower");
    expect(loan.finalDelivery.records.map((record) => record.kind)).toEqual([
      "borrower_gated_return",
    ]);
    expect(loan.pendingClaims.buyer.status).toBe("none");
    expect(loan.pendingClaims.borrower.status).toBe("none");
    expect(loan.recipientAuthorization.buyer.authorized).toBe(false);
    expect(report.coverage.complete).toBe(true);
    expect(report.coverage.missingEvidence).toEqual([]);
    const holder = report.holders.find((entry) => entry.address === BORROWER_REPAID);
    expect(holder?.roles).toEqual(["borrower", "gated_transfer_counterparty"]);
    expect(holder?.finalDeliveries.map((delivery) => delivery.kind)).toEqual([
      "borrower_gated_return",
    ]);
    expect(holder?.issuerDecisionIds).toContain("escrow_income_entitlement");
    const markdown = renderReconciliationMarkdown(report);
    assertHeaderNotice(report, markdown);
    expect(markdown).toContain("returned_to_borrower");
    expect(markdown).toContain(ESCROW_REPAID);
    const json = JSON.parse(renderReconciliationJson(report)) as {
      legalOwnershipNotice: string;
      loans: Array<{ escrow: string; reserve: string }>;
    };
    expect(json.legalOwnershipNotice).toBe(LEGAL_OWNERSHIP_NOTICE);
    expect(json.loans[0]?.escrow).toBe(ESCROW_REPAID);
    expect(json.loans[0]?.reserve).toBe((ONE * 20n).toString());
  });

  it("reports a liquidated loan with orphaned NOTE moved to the shared cover pool", () => {
    const borrower = account(11);
    const buyer = account(12);
    const escrow = escrowAddressForCounter(COVER, 21, PASS);
    const gatedDeposit = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: borrower,
      to: escrow,
      amount: ONE * 1000n,
    });
    const orphanTransfer = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 400,
      closedAt: "2026-12-20T11:00:00Z",
      from: escrow,
      to: COVER,
      amount: ONE * 400n,
    });
    const buyerDelivery = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 410,
      closedAt: "2026-12-20T11:05:00Z",
      from: escrow,
      to: buyer,
      amount: ONE * 600n,
    });
    const reserveDeposit = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 90,
      closedAt: "2026-12-20T09:55:00Z",
      from: buyer,
      to: escrow,
      amount: ONE * 1000n,
    });
    const borrowProceeds = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: POOL,
      to: borrower,
      amount: ONE * 850n,
      txHash: gatedDeposit.txHash,
    });
    const data = baseData({
      snapshot: point(1000, "2026-12-20T22:00:00Z"),
      cover: {
        pooledNotes: ONE * 400n,
        pooledGated: ONE * 400n,
        pendingNotes: 0n,
        gatedBalance: ONE * 400n,
        gatedAuthorized: { value: true, error: null },
      },
      loans: [
        loanRead({
          escrow,
          borrower,
          buyer,
          status: "Settled",
        }),
      ],
      holders: [
        holderRead({ address: borrower, sources: ["loan_party"], gatedAuthorized: true }),
        holderRead({ address: buyer, sources: ["loan_party"], gatedAuthorized: true }),
      ],
      events: {
        cover: [],
        escrows: [],
        gatedTransfers: [
          decodeTokenTransferEvent(gatedDeposit, GATED) as TokenTransferEvent,
          decodeTokenTransferEvent(orphanTransfer, GATED) as TokenTransferEvent,
          decodeTokenTransferEvent(buyerDelivery, GATED) as TokenTransferEvent,
        ],
        cashTransfers: [
          decodeTokenTransferEvent(reserveDeposit, CASH) as TokenTransferEvent,
          decodeTokenTransferEvent(borrowProceeds, CASH) as TokenTransferEvent,
        ],
      },
    });

    const report = buildReconciliationReport(data);
    const loan = report.loans[0];
    if (!loan) throw new Error("missing liquidated loan");
    expect(loan.finalDelivery.status).toBe("delivered");
    expect(loan.finalDelivery.records.map((record) => record.kind)).toEqual([
      "orphan_pool_transfer",
      "buyer_gated_claim",
    ]);
    expect(loan.escrowCustody.flowDifference).toBe(0n);
    expect(loan.escrowCustody.exits).toHaveLength(2);
    expect(loan.escrowCustody.exits[0]?.reason).toBe("orphan_pooling");
    expect(loan.escrowCustody.exits[0]?.heldInEscrow?.duration.ledgers).toBe(300);
    expect(loan.escrowCustody.exits[1]?.reason).toBe("buyer_claim_delivery");
    expect(loan.escrowCustody.exits[1]?.heldInEscrow?.duration.ledgers).toBe(310);
    expect(loan.sharedCoverCustody.totalTransferred).toBe(ONE * 400n);
    expect(loan.sharedCoverCustody.transfersFromEscrow).toHaveLength(1);
    expect(
      loan.sharedCoverCustody.elapsedSinceFirstObservedInflow?.duration.ledgers,
    ).toBe(600);
    expect(report.market.sharedPool.custodyIntervals).toHaveLength(1);
    expect(report.market.sharedPool.custodyIntervals[0]).toMatchObject({
      quantity: ONE * 400n,
      closed: false,
    });
    expect(report.market.sharedPool.custodyIntervals[0]?.fromPoint?.ledger).toBe(400);
    expect(report.market.sharedPool.custodyIntervals[0]?.toPoint.ledger).toBe(1000);
    expect(report.market.sharedPool.custodyIntervals[0]?.duration.ledgers).toBe(600);
    expect(loan.noteAccounting.orphansPendingSync).toBe(0n);
    expect(loan.pendingClaims.buyer.status).toBe("none");
    expect(loan.issuerDecisionIds).toContain("shared_pool_income_entitlement");
    const pool = report.market.sharedPool;
    expect(pool.observedInflowTotal).toBe(ONE * 400n);
    expect(pool.inflows).toHaveLength(1);
    expect(pool.inflows[0]?.escrow).toBe(escrow);
    expect(pool.balanceDifference).toBe(0n);
    expect(pool.pooledNotes).toBe(ONE * 400n);
    expect(pool.pooledGated).toBe(ONE * 400n);
    expect(decisionsById(report).has("shared_pool_income_entitlement")).toBe(true);
    const markdown = renderReconciliationMarkdown(report);
    assertHeaderNotice(report, markdown);
    expect(markdown).toContain("Shared cover custody for this loan");
    expect(markdown).toContain("orphan_pool_transfer");
  });

  it("reports deferred delivery and a blocked buyer claim for an unauthorized recipient", () => {
    const borrower = account(21);
    const buyer = account(22);
    const escrow = escrowAddressForCounter(COVER, 22, PASS);
    const gatedDeposit = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: borrower,
      to: escrow,
      amount: ONE * 1000n,
    });
    const reserveDeposit = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 90,
      closedAt: "2026-12-20T09:55:00Z",
      from: buyer,
      to: escrow,
      amount: ONE * 1000n,
    });
    const gatedHeld = escrowHeldEnvelope({
      escrow,
      name: "gated_held",
      account: buyer,
      amount: ONE * 800n,
      ledger: 500,
      closedAt: "2026-12-20T12:00:00Z",
    });
    const borrowerHeld = escrowHeldEnvelope({
      escrow,
      name: "borrower_gated_held",
      account: borrower,
      amount: ONE * 200n,
      ledger: 490,
      closedAt: "2026-12-20T11:59:00Z",
    });
    const data = baseData({
      snapshot: point(800, "2026-12-20T14:00:00Z"),
      loans: [
        loanRead({
          escrow,
          borrower,
          buyer,
          status: "Settled",
          gatedBalance: ONE * 1000n,
          borrowerGated: ONE * 200n,
          cashBalance: ONE * 50n,
        }),
      ],
      holders: [
        holderRead({ address: borrower, sources: ["loan_party"], gatedAuthorized: true }),
        holderRead({ address: buyer, sources: ["loan_party"], gatedAuthorized: false }),
      ],
      events: {
        cover: [],
        escrows: [
          decodeEscrowEvent(borrowerHeld, escrow) as EscrowEvent,
          decodeEscrowEvent(gatedHeld, escrow) as EscrowEvent,
        ],
        gatedTransfers: [
          decodeTokenTransferEvent(gatedDeposit, GATED) as TokenTransferEvent,
        ],
        cashTransfers: [
          decodeTokenTransferEvent(reserveDeposit, CASH) as TokenTransferEvent,
        ],
      },
    });

    const report = buildReconciliationReport(data);
    const loan = report.loans[0];
    if (!loan) throw new Error("missing deferred delivery loan");
    expect(loan.pendingClaims.buyer.status).toBe("blocked_pending_authorization");
    expect(loan.pendingClaims.buyer.gated).toBe(ONE * 800n);
    expect(loan.pendingClaims.buyer.cash).toBe(ONE * 50n);
    expect(loan.pendingClaims.buyer.events.map((event) => event.kind)).toEqual([
      "gated_held",
    ]);
    expect(loan.pendingClaims.borrower.status).toBe("available");
    expect(loan.pendingClaims.borrower.gated).toBe(ONE * 200n);
    expect(loan.pendingClaims.borrower.events.map((event) => event.kind)).toEqual([
      "borrower_gated_held",
    ]);
    expect(loan.finalDelivery.status).toBe("blocked_pending_authorization");
    expect(loan.finalDelivery.remainingGatedInEscrow).toBe(ONE * 1000n);
    expect(loan.finalDelivery.pendingGatedForBuyer).toBe(ONE * 800n);
    expect(loan.recipientAuthorization.buyer.authorized).toBe(false);
    const ids = decisionsById(report);
    expect(ids.has(`authorize_recipient:buyer:${escrow}`)).toBe(true);
    expect(ids.has(`pending_claim_income:buyer:${escrow}`)).toBe(true);
    expect(ids.has(`pending_claim_income:borrower:${escrow}`)).toBe(true);
    expect(loan.issuerDecisionIds).toContain("escrow_income_entitlement");
    expect(loan.issuerDecisionIds).toContain(`authorize_recipient:buyer:${escrow}`);
    const buyerHolder = report.holders.find((entry) => entry.address === buyer);
    const buyerClaims = buyerHolder?.pendingClaims.filter(
      (claim) => claim.kind === "buyer_claim",
    );
    expect(buyerClaims).toHaveLength(2);
    const gatedClaim = buyerClaims?.find((claim) => claim.asset === GATED);
    expect(gatedClaim).toMatchObject({
      escrow,
      asset: GATED,
      amount: ONE * 800n,
      status: "blocked_pending_authorization",
      requestedNoteAmount: null,
    });
    const cashClaim = buyerClaims?.find((claim) => claim.asset === CASH);
    expect(cashClaim).toMatchObject({
      escrow,
      asset: CASH,
      amount: ONE * 50n,
      status: "available",
    });
    expect(buyerHolder?.issuerDecisionIds).toContain(
      `authorize_recipient:buyer:${escrow}`,
    );
    expect(buyerHolder?.issuerDecisionIds).not.toContain(
      `authorize_recipient:borrower:${escrow}`,
    );
    expect(buyerHolder?.issuerDecisionIds).not.toContain(
      `pending_claim_income:borrower:${escrow}`,
    );
    const borrowerHolder = report.holders.find((entry) => entry.address === borrower);
    const borrowerClaim = borrowerHolder?.pendingClaims.find(
      (claim) => claim.kind === "borrower_withdraw_gated",
    );
    expect(borrowerClaim).toMatchObject({
      escrow,
      asset: GATED,
      amount: ONE * 200n,
      storedEntitlement: ONE * 200n,
      shortfall: 0n,
      status: "available",
    });
    expect(borrowerHolder?.issuerDecisionIds).not.toContain(
      `authorize_recipient:buyer:${escrow}`,
    );
    expect(borrowerHolder?.issuerDecisionIds).not.toContain(
      `pending_claim_income:buyer:${escrow}`,
    );
    const markdown = renderReconciliationMarkdown(report);
    assertHeaderNotice(report, markdown);
    expect(markdown).toContain("blocked_pending_authorization");
    expect(markdown).toContain(`authorize_recipient:buyer:${escrow}`);
    expect(markdown).toContain("[requires issuer decision]");
  });

  it("reports a pending redemption from a recorded redeem_requested event", () => {
    const data = baseData({
      snapshot: point(585, "2026-12-20T15:59:35Z"),
      cover: {
        pooledNotes: ONE * 1000n,
        pooledGated: ONE * 1000n,
        pendingNotes: 9_990_000_000n,
        gatedBalance: ONE * 1000n,
        gatedAuthorized: { value: true, error: null },
      },
      holders: [
        holderRead({
          address: RECORDED_HOLDER,
          sources: ["cover_event"],
          gatedAuthorized: true,
          noteRegistered: true,
        }),
      ],
      events: {
        cover: RECORDED_COVER_EVENTS.filter(
          (event) => event.kind === "redeem_requested",
        ),
        escrows: [],
        gatedTransfers: [],
        cashTransfers: [],
      },
      pendingRedeemRequests: [
        {
          holder: RECORDED_HOLDER,
          amount: 9_990_000_000n,
          minPayout: 0n,
          readyLedger: 17_860,
        },
      ],
    });

    const report = buildReconciliationReport(data);
    expect(report.summary.pendingRedemptionRequests).toBe(1);
    expect(report.summary.completedRedemptions).toBe(0);
    const pending = report.market.pendingRedeemRequests[0];
    if (!pending) throw new Error("missing pending redemption");
    expect(pending.holder).toBe(RECORDED_HOLDER);
    expect(pending.amount).toBe(9_990_000_000n);
    expect(pending.ready).toBe(false);
    expect(pending.payoutEligible).toBe(true);
    expect(pending.status).toBe("conditional");
    expect(pending.readyLedger).toBe(17_860);
    expect(pending.estimatedPayout).toBe(9_990_000_000n);
    expect(pending.requestPoint?.ledger).toBe(580);
    const holder = report.holders.find((entry) => entry.address === RECORDED_HOLDER);
    if (!holder) throw new Error("missing recorded holder");
    expect(holder.roles).toContain("redeemer");
    expect(holder.pendingRedemption?.estimatedPayout).toBe(9_990_000_000n);
    const redemptionClaim = holder.pendingClaims.find(
      (claim) => claim.kind === "redemption_request",
    );
    expect(redemptionClaim).toMatchObject({
      asset: GATED,
      amount: 9_990_000_000n,
      requestedNoteAmount: 9_990_000_000n,
      status: "conditional",
    });
    expect(holder.redemptionEpisodes).toHaveLength(1);
    const episode = holder.redemptionEpisodes[0];
    if (!episode) throw new Error("missing pending episode");
    expect(episode.status).toBe("pending");
    expect(episode.requestToOutcomeDuration).toBeNull();
    const ids = decisionsById(report);
    expect(ids.has("redemption_delay_income")).toBe(true);
    expect(ids.has(`pending_redemption_income:${RECORDED_HOLDER}`)).toBe(true);
    expect(holder.issuerDecisionIds).toContain(
      `pending_redemption_income:${RECORDED_HOLDER}`,
    );
    const markdown = renderReconciliationMarkdown(report);
    assertHeaderNotice(report, markdown);
    expect(markdown).toContain("Pending redemption requests");
    expect(markdown).toContain(RECORDED_HOLDER);
    expect(markdown).toContain("999.0000000");
  });

  it("reports a completed redemption with shared cover custody and final delivery", () => {
    const holder = account(31);
    const borrower = account(32);
    const buyer = account(33);
    const escrow = escrowAddressForCounter(COVER, 23, PASS);
    const request = coverRequestedEnvelope({
      holder,
      amount: ONE * 500n,
      minPayout: 0n,
      readyLedger: 17_380,
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
    });
    const completed = coverOutcomeEnvelope({
      name: "redeem_completed",
      holder,
      amount: ONE * 400n,
      ledger: 17_400,
      closedAt: "2026-12-21T05:00:00Z",
    });
    const payoutTransfer = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 17_400,
      closedAt: "2026-12-21T05:00:00Z",
      from: COVER,
      to: holder,
      amount: ONE * 400n,
    });
    const gatedDeposit = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 40,
      closedAt: "2026-12-20T09:00:00Z",
      from: borrower,
      to: escrow,
      amount: ONE * 800n,
    });
    const orphanTransfer = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 50,
      closedAt: "2026-12-20T09:05:00Z",
      from: escrow,
      to: COVER,
      amount: ONE * 800n,
    });
    const reserveDeposit = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 35,
      closedAt: "2026-12-20T08:55:00Z",
      from: buyer,
      to: escrow,
      amount: ONE * 800n,
    });
    const data = baseData({
      snapshot: point(17_500, "2026-12-21T05:20:00Z"),
      cover: {
        pooledNotes: ONE * 500n,
        pooledGated: ONE * 400n,
        pendingNotes: 0n,
        gatedBalance: ONE * 400n,
        gatedAuthorized: { value: true, error: null },
      },
      loans: [
        loanRead({
          escrow,
          borrower,
          buyer,
          reserve: ONE * 800n,
          collateralAmount: ONE * 800n,
          status: "Settled",
        }),
      ],
      holders: [
        holderRead({ address: borrower, sources: ["loan_party"], gatedAuthorized: true }),
        holderRead({ address: buyer, sources: ["loan_party"], gatedAuthorized: true }),
        holderRead({
          address: holder,
          sources: ["cover_event"],
          gatedAuthorized: true,
          noteRegistered: true,
          noteBalance: ONE * 500n,
        }),
      ],
      events: {
        cover: [
          decodeCoverEvent(request, COVER) as CoverEvent,
          decodeCoverEvent(completed, COVER) as CoverEvent,
        ],
        escrows: [],
        gatedTransfers: [
          decodeTokenTransferEvent(gatedDeposit, GATED) as TokenTransferEvent,
          decodeTokenTransferEvent(orphanTransfer, GATED) as TokenTransferEvent,
          decodeTokenTransferEvent(payoutTransfer, GATED) as TokenTransferEvent,
        ],
        cashTransfers: [
          decodeTokenTransferEvent(reserveDeposit, CASH) as TokenTransferEvent,
        ],
      },
    });

    const report = buildReconciliationReport(data);
    expect(report.summary.completedRedemptions).toBe(1);
    expect(report.summary.pendingRedemptionRequests).toBe(0);
    const history = report.market.redemptionHistory[0];
    if (!history) throw new Error("missing redemption history");
    expect(history.status).toBe("completed");
    expect(history.payout).toBe(ONE * 400n);
    expect(history.requestPoint?.ledger).toBe(100);
    expect(history.completedPoint?.ledger).toBe(17_400);
    expect(history.requestEvidence).toBe("observed");
    expect(history.requestToOutcomeDuration?.duration.ledgers).toBe(17_300);
    expect(history.requestToOutcomeDuration?.from?.ledger).toBe(100);
    expect(history.requestToOutcomeDuration?.to.ledger).toBe(17_400);
    const redeemer = report.holders.find((entry) => entry.address === holder);
    if (!redeemer) throw new Error("missing completed redeemer");
    expect(redeemer.pendingRedemption).toBeNull();
    expect(redeemer.finalDeliveries).toHaveLength(1);
    expect(redeemer.finalDeliveries[0]).toMatchObject({
      kind: "redemption_payout",
      recipient: holder,
      quantity: ONE * 400n,
      status: "delivered",
    });
    expect(redeemer.finalDeliveries[0]?.point.ledger).toBe(17_400);
    expect(redeemer.redemptionEpisodes[0]?.status).toBe("completed");
    expect(report.market.sharedPool.observedInflowTotal).toBe(ONE * 800n);
    expect(report.market.sharedPool.observedOutflowTotal).toBe(ONE * 400n);
    expect(report.market.sharedPool.balanceDifference).toBe(0n);
    expect(report.market.sharedPool.outflows[0]?.to).toBe(holder);
    expect(report.market.sharedPool.custodyIntervals).toHaveLength(2);
    expect(report.market.sharedPool.custodyIntervals[0]).toMatchObject({
      quantity: ONE * 400n,
      closed: true,
    });
    expect(report.market.sharedPool.custodyIntervals[0]?.duration.ledgers).toBe(
      17_350,
    );
    expect(report.market.sharedPool.custodyIntervals[1]).toMatchObject({
      quantity: ONE * 400n,
      closed: false,
    });
    expect(report.market.sharedPool.custodyIntervals[1]?.duration.ledgers).toBe(
      17_450,
    );
    expect(
      report.loans[0]?.sharedCoverCustody.elapsedSinceFirstObservedInflow?.duration
        .ledgers,
    ).toBe(17_450);
    const markdown = renderReconciliationMarkdown(report);
    assertHeaderNotice(report, markdown);
    expect(markdown).toContain("Redemption history");
    expect(markdown).toContain("completed");
    expect(markdown).toContain("redemption_payout");
  });

  it("reports a cancelled redemption from recorded cover events", () => {
    const data = baseData({
      snapshot: point(600, "2026-12-20T16:00:00Z"),
      cover: {
        pooledNotes: ONE * 1000n,
        pooledGated: ONE * 1000n,
        pendingNotes: 0n,
        gatedBalance: ONE * 1000n,
        gatedAuthorized: { value: true, error: null },
      },
      holders: [
        holderRead({
          address: RECORDED_HOLDER,
          sources: ["cover_event"],
          gatedAuthorized: true,
          noteRegistered: true,
          noteBalance: ONE * 1000n,
        }),
      ],
      events: {
        cover: RECORDED_COVER_EVENTS,
        escrows: [],
        gatedTransfers: [],
        cashTransfers: [],
      },
    });

    const report = buildReconciliationReport(data);
    expect(report.summary.cancelledRedemptions).toBe(1);
    expect(report.summary.pendingRedemptionRequests).toBe(0);
    const holder = report.holders.find((entry) => entry.address === RECORDED_HOLDER);
    if (!holder) throw new Error("missing cancelled holder");
    expect(holder.pendingRedemption).toBeNull();
    expect(holder.redemptionEpisodes[0]?.status).toBe("cancelled");
    expect(holder.redemptionEpisodes[0]?.ready).toBe(false);
    expect(holder.redemptionEpisodes[0]?.cancelled?.point.ledger).toBe(587);
    expect(holder.redemptionEpisodes[0]?.requestToOutcomeDuration?.duration.ledgers).toBe(
      7,
    );
    expect(holder.finalDeliveries).toEqual([]);
    expect(holder.indirectNoteExposure.totalNoteExposure).toBe(ONE * 1000n);
    expect(holder.indirectNoteExposure.estimatedProRataGated).toBe(ONE * 1000n);
    expect(holder.issuerDecisionIds).toContain("note_indirect_exposure");
  });

  it("reports matched cancellation readiness from the cancellation ledger", () => {
    const holders = [account(70), account(71), account(72)];
    const readyLedger = 200;
    const cancellationLedgers = [199, 200, 201];
    const coverEvents: CoverEvent[] = [];
    for (const [index, holder] of holders.entries()) {
      const ledger = cancellationLedgers[index];
      if (ledger === undefined) throw new Error("missing cancellation ledger");
      const requested = coverRequestedEnvelope({
        holder,
        amount: ONE * 100n,
        minPayout: 0n,
        readyLedger,
        ledger: 100,
        closedAt: "2026-12-20T10:00:00Z",
      });
      const cancelled = coverOutcomeEnvelope({
        name: "redeem_cancelled",
        holder,
        amount: ONE * 100n,
        ledger,
        closedAt: "2026-12-20T10:05:00Z",
      });
      coverEvents.push(
        decodeCoverEvent(requested, COVER) as CoverEvent,
        decodeCoverEvent(cancelled, COVER) as CoverEvent,
      );
    }
    const report = buildReconciliationReport(
      baseData({
        snapshot: point(300, "2026-12-20T11:00:00Z"),
        holders: holders.map((address) =>
          holderRead({ address, sources: ["cover_event"], gatedAuthorized: true }),
        ),
        events: {
          cover: coverEvents,
          escrows: [],
          gatedTransfers: [],
          cashTransfers: [],
        },
      }),
    );
    const expectedReadiness = [false, true, true];
    for (const [index, holder] of holders.entries()) {
      const holderReport = report.holders.find((entry) => entry.address === holder);
      const episode = holderReport?.redemptionEpisodes[0];
      expect(episode?.status).toBe("cancelled");
      expect(episode?.ready).toBe(expectedReadiness[index]);
      const history = report.market.redemptionHistory.find(
        (item) => item.holder === holder,
      );
      expect(history?.ready).toBe(expectedReadiness[index]);
    }
    const markdown = renderReconciliationMarkdown(report);
    expect(markdown).toContain("(not ready)");
    expect(markdown).toContain("(ready)");
  });

  it("reports a pending redemption estimate in GATED and blocks completion below min payout", () => {
    const holder = account(51);
    const request = coverRequestedEnvelope({
      holder,
      amount: ONE * 100n,
      minPayout: ONE * 90n,
      readyLedger: 150,
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
    });
    const backingInflow = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 50,
      closedAt: "2026-12-20T09:00:00Z",
      from: escrowAddressForCounter(COVER, 43, PASS),
      to: COVER,
      amount: ONE * 400n,
    });
    const data = baseData({
      snapshot: point(200, "2026-12-20T10:02:00Z"),
      cover: {
        pooledNotes: ONE * 500n,
        pooledGated: ONE * 400n,
        pendingNotes: ONE * 100n,
        gatedBalance: ONE * 400n,
        gatedAuthorized: { value: true, error: null },
      },
      holders: [
        holderRead({
          address: holder,
          sources: ["cover_event"],
          gatedAuthorized: true,
          noteRegistered: true,
        }),
      ],
      events: {
        cover: [decodeCoverEvent(request, COVER) as CoverEvent],
        escrows: [],
        gatedTransfers: [
          decodeTokenTransferEvent(backingInflow, GATED) as TokenTransferEvent,
        ],
        cashTransfers: [],
      },
      pendingRedeemRequests: [
        { holder, amount: ONE * 100n, minPayout: ONE * 90n, readyLedger: 150 },
      ],
    });
    const report = buildReconciliationReport(data);
    const pending = report.market.pendingRedeemRequests[0];
    if (!pending) throw new Error("missing pending redemption");
    expect(pending.ready).toBe(true);
    expect(pending.estimatedPayout).toBe(ONE * 80n);
    expect(pending.payoutEligible).toBe(false);
    expect(pending.status).toBe("blocked_payout_ineligible");
    expect(pending.eligibilityReasons.join(" ")).toMatch(/PayoutBelowMin/);
    expect(pending.detail).toMatch(/blocked/);
    const holderReport = report.holders.find((entry) => entry.address === holder);
    const claim = holderReport?.pendingClaims.find(
      (entry) => entry.kind === "redemption_request",
    );
    expect(claim).toMatchObject({
      asset: GATED,
      amount: ONE * 80n,
      requestedNoteAmount: ONE * 100n,
      status: "blocked_payout_ineligible",
    });
    expect(claim?.detail).toMatch(/min_payout/);
    expect(report.coverage.complete).toBe(true);
  });

  it("preserves stored borrower entitlement and exposes clawback shortfall", () => {
    const borrower = account(52);
    const buyer = account(53);
    const escrow = escrowAddressForCounter(COVER, 33, PASS);
    const partial = buildReconciliationReport(
      baseData({
        loans: [
          loanRead({
            escrow,
            borrower,
            buyer,
            status: "Settled",
            gatedBalance: ONE * 50n,
            borrowerGated: ONE * 200n,
          }),
        ],
        holders: [
          holderRead({ address: borrower, sources: ["loan_party"], gatedAuthorized: true }),
        ],
      }),
    );
    const partialClaim = partial.loans[0]?.pendingClaims.borrower;
    expect(partialClaim).toMatchObject({
      status: "available",
      gated: ONE * 50n,
      storedGatedEntitlement: ONE * 200n,
      gatedShortfall: ONE * 150n,
    });
    const partialHolder = partial.holders.find((entry) => entry.address === borrower);
    expect(
      partialHolder?.pendingClaims.find((entry) => entry.kind === "borrower_withdraw_gated"),
    ).toMatchObject({
      amount: ONE * 50n,
      storedEntitlement: ONE * 200n,
      shortfall: ONE * 150n,
      status: "available",
    });
    const empty = buildReconciliationReport(
      baseData({
        loans: [
          loanRead({
            escrow,
            borrower,
            buyer,
            status: "Settled",
            gatedBalance: 0n,
            borrowerGated: ONE * 200n,
          }),
        ],
        holders: [
          holderRead({ address: borrower, sources: ["loan_party"], gatedAuthorized: true }),
        ],
      }),
    );
    const emptyClaim = empty.loans[0]?.pendingClaims.borrower;
    expect(emptyClaim).toMatchObject({
      status: "blocked_insufficient_gated",
      gated: 0n,
      storedGatedEntitlement: ONE * 200n,
      gatedShortfall: ONE * 200n,
    });
    const emptyHolder = empty.holders.find((entry) => entry.address === borrower);
    expect(
      emptyHolder?.pendingClaims.find((entry) => entry.kind === "borrower_withdraw_gated"),
    ).toMatchObject({ amount: 0n, status: "blocked_insufficient_gated" });
  });

  it("evaluates escrow and recipient authorization independently for claims", () => {
    const borrower = account(54);
    const buyer = account(55);
    const escrow = escrowAddressForCounter(COVER, 34, PASS);
    const revokedEscrow = buildReconciliationReport(
      baseData({
        loans: [
          loanRead({
            escrow,
            borrower,
            buyer,
            status: "Settled",
            collateralAmount: ONE * 1000n,
            gatedBalance: ONE * 1000n,
            cashBalance: ONE * 50n,
            escrowAuthorized: false,
          }),
        ],
        holders: [
          holderRead({ address: buyer, sources: ["loan_party"], gatedAuthorized: true }),
        ],
      }),
    );
    const revokedLoan = revokedEscrow.loans[0];
    expect(revokedLoan?.pendingClaims.buyer.status).toBe("blocked_pending_authorization");
    expect(revokedLoan?.pendingClaims.buyer.gatedStatus).toBe(
      "blocked_pending_authorization",
    );
    expect(revokedLoan?.pendingClaims.buyer.cashStatus).toBe("available");
    const escrowDecision = revokedEscrow.issuerDecisions.find(
      (decision) => decision.id === `authorize_escrow:${escrow}`,
    );
    expect(escrowDecision?.relatedAddresses).toEqual([escrow]);
    expect(
      decisionsById(revokedEscrow).has(`authorize_recipient:buyer:${escrow}`),
    ).toBe(false);
    const revokedBuyer = revokedEscrow.holders.find((entry) => entry.address === buyer);
    const revokedClaims = revokedBuyer?.pendingClaims ?? [];
    expect(revokedClaims.find((claim) => claim.asset === GATED)?.status).toBe(
      "blocked_pending_authorization",
    );
    expect(revokedClaims.find((claim) => claim.asset === CASH)?.status).toBe("available");

    const unknownRecipient = buildReconciliationReport(
      baseData({
        loans: [
          loanRead({
            escrow,
            borrower,
            buyer,
            status: "Settled",
            gatedBalance: ONE * 1000n,
            cashBalance: ONE * 10n,
          }),
        ],
        holders: [
          holderRead({ address: buyer, sources: ["loan_party"], gatedAuthorized: null }),
        ],
      }),
    );
    const unknownLoan = unknownRecipient.loans[0];
    expect(unknownLoan?.pendingClaims.buyer.gatedStatus).toBe("conditional");
    expect(unknownLoan?.pendingClaims.buyer.cashStatus).toBe("available");
    const unknownBuyer = unknownRecipient.holders.find((entry) => entry.address === buyer);
    const unknownClaims = unknownBuyer?.pendingClaims ?? [];
    expect(unknownClaims.find((claim) => claim.asset === GATED)?.status).toBe("conditional");
    expect(unknownClaims.find((claim) => claim.asset === CASH)?.status).toBe("available");
    expect(unknownRecipient.coverage.missingEvidence.join(" ")).toMatch(
      /GATED authorization read failed/,
    );
  });

  it("preserves unmatched redemption outcomes without request events", () => {
    const completedHolder = account(56);
    const cancelledHolder = account(57);
    const escrowSource = escrowAddressForCounter(COVER, 35, PASS);
    const completed = coverOutcomeEnvelope({
      name: "redeem_completed",
      holder: completedHolder,
      amount: ONE * 400n,
      ledger: 200,
      closedAt: "2026-12-20T10:00:00Z",
    });
    const cancelled = coverOutcomeEnvelope({
      name: "redeem_cancelled",
      holder: cancelledHolder,
      amount: ONE * 500n,
      ledger: 210,
      closedAt: "2026-12-20T10:01:00Z",
    });
    const inflow = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 50,
      closedAt: "2026-12-20T09:00:00Z",
      from: escrowSource,
      to: COVER,
      amount: ONE * 400n,
    });
    const payout = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 200,
      closedAt: "2026-12-20T10:00:00Z",
      from: COVER,
      to: completedHolder,
      amount: ONE * 400n,
    });
    const data = baseData({
      snapshot: point(300, "2026-12-20T11:00:00Z"),
      cover: {
        pooledNotes: 0n,
        pooledGated: 0n,
        pendingNotes: 0n,
        gatedBalance: 0n,
        gatedAuthorized: { value: true, error: null },
      },
      holders: [
        holderRead({ address: completedHolder, sources: ["cover_event"], gatedAuthorized: true }),
        holderRead({ address: cancelledHolder, sources: ["cover_event"], gatedAuthorized: true }),
      ],
      events: {
        cover: [
          decodeCoverEvent(completed, COVER) as CoverEvent,
          decodeCoverEvent(cancelled, COVER) as CoverEvent,
        ],
        escrows: [],
        gatedTransfers: [
          decodeTokenTransferEvent(inflow, GATED) as TokenTransferEvent,
          decodeTokenTransferEvent(payout, GATED) as TokenTransferEvent,
        ],
        cashTransfers: [],
      },
    });
    const report = buildReconciliationReport(data);
    expect(report.summary.completedRedemptions).toBe(1);
    expect(report.summary.cancelledRedemptions).toBe(1);
    const completedHistory = report.market.redemptionHistory.find(
      (item) => item.holder === completedHolder,
    );
    expect(completedHistory).toMatchObject({
      status: "completed",
      amount: null,
      minPayout: null,
      readyLedger: null,
      ready: true,
      requestPoint: null,
      requestEvidence: "missing",
      payout: ONE * 400n,
    });
    const completedHolderReport = report.holders.find(
      (entry) => entry.address === completedHolder,
    );
    expect(completedHolderReport?.finalDeliveries).toHaveLength(1);
    expect(completedHolderReport?.finalDeliveries[0]).toMatchObject({
      kind: "redemption_payout",
      quantity: ONE * 400n,
    });
    expect(report.market.sharedPool.observedOutflowTotal).toBe(ONE * 400n);
    const cancelledHistory = report.market.redemptionHistory.find(
      (item) => item.holder === cancelledHolder,
    );
    expect(cancelledHistory).toMatchObject({
      status: "cancelled",
      amount: null,
      requestEvidence: "missing",
      ready: null,
      payout: null,
    });
    expect(cancelledHistory?.cancelledPoint?.ledger).toBe(210);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.missingEvidence.join(" ")).toMatch(
      /no matching redeem_requested event/,
    );
    const markdown = renderReconciliationMarkdown(report);
    const completedLine = markdown
      .split("\n")
      .find((line) => line.startsWith("  - completed:"));
    const cancelledLine = markdown
      .split("\n")
      .find((line) => line.startsWith("  - cancelled:"));
    expect(completedLine).toContain("(ready)");
    expect(completedLine).not.toContain("not ready");
    expect(cancelledLine).toContain("(readiness unknown)");
  });

  it("marks the report inconsistent when collection crosses an unresolved state change", () => {
    const holder = account(58);
    const request = coverRequestedEnvelope({
      holder,
      amount: ONE * 100n,
      minPayout: 0n,
      readyLedger: 200,
      ledger: 99,
      closedAt: "2026-12-20T09:59:00Z",
    });
    const report = buildReconciliationReport(
      baseData({
        snapshot: point(100, "2026-12-20T10:00:00Z"),
        collection: { startLedger: 100, cutoffLedger: 100, endLedger: 105 },
        holders: [
          holderRead({ address: holder, sources: ["cover_event"], gatedAuthorized: true }),
        ],
        events: {
          cover: [decodeCoverEvent(request, COVER) as CoverEvent],
          escrows: [],
          gatedTransfers: [],
          cashTransfers: [],
        },
      }),
    );
    expect(report.holders[0]?.redemptionEpisodes[0]?.status).toBe("unknown");
    expect(report.coverage.consistent).toBe(false);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.inconsistencies.join(" ")).toMatch(/state changed during collection/);
    expect(report.coverage.warnings.some((warning) => warning.startsWith("inconsistent:"))).toBe(
      true,
    );
    expect(renderReconciliationMarkdown(report)).toContain("Consistent: no");

    const withinLedger = buildReconciliationReport(
      baseData({
        snapshot: point(100, "2026-12-20T10:00:00Z"),
        collection: { startLedger: 100, cutoffLedger: 100, endLedger: 100 },
        holders: [
          holderRead({ address: holder, sources: ["cover_event"], gatedAuthorized: true }),
        ],
        events: {
          cover: [decodeCoverEvent(request, COVER) as CoverEvent],
          escrows: [],
          gatedTransfers: [],
          cashTransfers: [],
        },
      }),
    );
    expect(withinLedger.holders[0]?.redemptionEpisodes[0]?.status).toBe("unknown");
    expect(withinLedger.coverage.consistent).toBe(true);
    expect(withinLedger.coverage.complete).toBe(false);
    expect(withinLedger.coverage.missingEvidence.join(" ")).toMatch(/outcome is unknown/);
  });

  it("matches pool-to-borrower proceeds by collateral transaction and reports ambiguity", () => {
    const borrower = account(59);
    const buyer = account(60);
    const escrowOne = escrowAddressForCounter(COVER, 36, PASS);
    const escrowTwo = escrowAddressForCounter(COVER, 37, PASS);
    const depositOne = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: borrower,
      to: escrowOne,
      amount: ONE * 1000n,
      txHash: deterministicHash("loan-one"),
    });
    const depositTwo = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 200,
      closedAt: "2026-12-20T11:00:00Z",
      from: borrower,
      to: escrowTwo,
      amount: ONE * 1000n,
      txHash: deterministicHash("loan-two"),
    });
    const borrowOne = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: POOL,
      to: borrower,
      amount: ONE * 850n,
      txHash: depositOne.txHash,
    });
    const borrowTwo = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 200,
      closedAt: "2026-12-20T11:00:00Z",
      from: POOL,
      to: borrower,
      amount: ONE * 850n,
      txHash: depositTwo.txHash,
    });
    const report = buildReconciliationReport(
      baseData({
        snapshot: point(300, "2026-12-20T12:00:00Z"),
        loans: [
          loanRead({ escrow: escrowOne, borrower, buyer, status: "Open" }),
          loanRead({ escrow: escrowTwo, borrower, buyer, status: "Open" }),
        ],
        holders: [
          holderRead({ address: borrower, sources: ["loan_party"], gatedAuthorized: true }),
        ],
        events: {
          cover: [],
          escrows: [],
          gatedTransfers: [
            decodeTokenTransferEvent(depositOne, GATED) as TokenTransferEvent,
            decodeTokenTransferEvent(depositTwo, GATED) as TokenTransferEvent,
          ],
          cashTransfers: [
            decodeTokenTransferEvent(borrowOne, CASH) as TokenTransferEvent,
            decodeTokenTransferEvent(borrowTwo, CASH) as TokenTransferEvent,
          ],
        },
      }),
    );
    expect(report.loans[0]?.deposits.borrowProceeds).toMatchObject({
      source: "event",
      txHash: depositOne.txHash,
    });
    expect(report.loans[0]?.deposits.borrowProceeds.point?.ledger).toBe(100);
    expect(report.loans[1]?.deposits.borrowProceeds).toMatchObject({
      source: "event",
      txHash: depositTwo.txHash,
    });
    expect(report.loans[1]?.deposits.borrowProceeds.point?.ledger).toBe(200);
    expect(report.loans[0]?.deposits.borrowProceeds.note).toMatch(/from the pool to the borrower/);

    const escrow = escrowAddressForCounter(COVER, 38, PASS);
    const deposit = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: borrower,
      to: escrow,
      amount: ONE * 1000n,
      txHash: deterministicHash("loan-ambiguous"),
    });
    const first = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: POOL,
      to: borrower,
      amount: ONE * 850n,
      txHash: deposit.txHash,
      transactionIndex: 1,
    });
    const second = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: POOL,
      to: borrower,
      amount: ONE * 850n,
      txHash: deposit.txHash,
      transactionIndex: 2,
    });
    const refund = transferEnvelope({
      token: CASH,
      asset: "USDC:ADMIN",
      ledger: 150,
      closedAt: "2026-12-20T10:01:00Z",
      from: escrow,
      to: borrower,
      amount: ONE * 850n,
      txHash: deterministicHash("refund"),
    });
    const ambiguous = buildReconciliationReport(
      baseData({
        snapshot: point(300, "2026-12-20T12:00:00Z"),
        loans: [loanRead({ escrow, borrower, buyer, status: "Open" })],
        events: {
          cover: [],
          escrows: [],
          gatedTransfers: [decodeTokenTransferEvent(deposit, GATED) as TokenTransferEvent],
          cashTransfers: [
            decodeTokenTransferEvent(first, CASH) as TokenTransferEvent,
            decodeTokenTransferEvent(second, CASH) as TokenTransferEvent,
            decodeTokenTransferEvent(refund, CASH) as TokenTransferEvent,
          ],
        },
      }),
    );
    expect(ambiguous.loans[0]?.deposits.borrowProceeds).toMatchObject({
      source: "ambiguous",
      point: null,
      txHash: null,
    });
    expect(ambiguous.coverage.missingEvidence.join(" ")).toMatch(/ambiguous/);

    const refundOnly = buildReconciliationReport(
      baseData({
        snapshot: point(300, "2026-12-20T12:00:00Z"),
        loans: [loanRead({ escrow, borrower, buyer, status: "Open" })],
        events: {
          cover: [],
          escrows: [],
          gatedTransfers: [decodeTokenTransferEvent(deposit, GATED) as TokenTransferEvent],
          cashTransfers: [decodeTokenTransferEvent(refund, CASH) as TokenTransferEvent],
        },
      }),
    );
    expect(refundOnly.loans[0]?.deposits.borrowProceeds).toMatchObject({
      source: "state_only",
      point: null,
      txHash: null,
    });
  });

  it("reports aggregate custody intervals for a complete shared pool drain", () => {
    const holder = account(61);
    const borrower = account(62);
    const buyer = account(63);
    const escrow = escrowAddressForCounter(COVER, 39, PASS);
    const deposit = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 40,
      closedAt: "2026-12-20T09:00:00Z",
      from: borrower,
      to: escrow,
      amount: ONE * 800n,
    });
    const inflow = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 50,
      closedAt: "2026-12-20T09:05:00Z",
      from: escrow,
      to: COVER,
      amount: ONE * 800n,
    });
    const outflow = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 17_400,
      closedAt: "2026-12-21T05:00:00Z",
      from: COVER,
      to: holder,
      amount: ONE * 800n,
    });
    const report = buildReconciliationReport(
      baseData({
        snapshot: point(17_500, "2026-12-21T05:20:00Z"),
        cover: {
          pooledNotes: 0n,
          pooledGated: 0n,
          pendingNotes: 0n,
          gatedBalance: 0n,
          gatedAuthorized: { value: true, error: null },
        },
        loans: [
          loanRead({
            escrow,
            borrower,
            buyer,
            reserve: ONE * 800n,
            collateralAmount: ONE * 800n,
            gatedBalance: 0n,
            status: "Settled",
          }),
        ],
        holders: [
          holderRead({ address: holder, sources: ["cover_event"], gatedAuthorized: true }),
        ],
        events: {
          cover: [],
          escrows: [],
          gatedTransfers: [
            decodeTokenTransferEvent(deposit, GATED) as TokenTransferEvent,
            decodeTokenTransferEvent(inflow, GATED) as TokenTransferEvent,
            decodeTokenTransferEvent(outflow, GATED) as TokenTransferEvent,
          ],
          cashTransfers: [],
        },
      }),
    );
    const intervals = report.market.sharedPool.custodyIntervals;
    expect(intervals).toHaveLength(1);
    expect(intervals[0]).toMatchObject({
      quantity: ONE * 800n,
      closed: true,
    });
    expect(intervals[0]?.fromPoint?.ledger).toBe(50);
    expect(intervals[0]?.toPoint.ledger).toBe(17_400);
    expect(intervals[0]?.duration.ledgers).toBe(17_350);
    expect(report.market.sharedPool.observedInflowTotal).toBe(ONE * 800n);
    expect(report.market.sharedPool.observedOutflowTotal).toBe(ONE * 800n);
    expect(report.market.sharedPool.balanceDifference).toBe(0n);
    expect(
      report.loans[0]?.sharedCoverCustody.elapsedSinceFirstObservedInflow?.duration
        .ledgers,
    ).toBe(17_450);
  });

  it("decodes map-valued and zero-value transfer events", () => {
    const holder = account(64);
    const base = transferEnvelope({
      token: GATED,
      asset: "GATED:GISS",
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
      from: COVER,
      to: holder,
      amount: ONE,
    });
    const mapValue = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(ONE * 5n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("to_muxed_id"),
        val: nativeToScVal(7n, { type: "u64" }),
      }),
    ]);
    const mapped = decodeTokenTransferEvent({ ...base, value: mapValue }, GATED);
    expect(mapped?.amount).toBe(ONE * 5n);
    const zero = decodeTokenTransferEvent(
      { ...base, value: nativeToScVal(0n, { type: "i128" }) },
      GATED,
    );
    expect(zero).toBeNull();
    const malformed = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("to_muxed_id"),
        val: nativeToScVal(7n, { type: "u64" }),
      }),
    ]);
    expect(() =>
      decodeTokenTransferEvent({ ...base, value: malformed }, GATED),
    ).toThrow(/unexpected amount/);
  });

  it("keeps exact u64 maturity seconds and returns a nullable ISO timestamp", () => {
    const borrower = account(65);
    const buyer = account(66);
    const escrow = escrowAddressForCounter(COVER, 40, PASS);
    const maturity = (1n << 64n) - 1n;
    const report = buildReconciliationReport(
      baseData({
        loans: [loanRead({ escrow, borrower, buyer, maturity, status: "Open" })],
      }),
    );
    expect(report.loans[0]?.maturity.unixSeconds).toBe(maturity);
    expect(report.loans[0]?.maturity.closedAt).toBeNull();
    expect(() => renderReconciliationMarkdown(report)).not.toThrow();
    expect(renderReconciliationMarkdown(report)).toContain("outside supported");
  });

  it("keeps configured holders with unknown NOTE exposure and records failed reads", () => {
    const address = account(67);
    const unknown = buildReconciliationReport(
      baseData({
        holders: [
          holderRead({
            address,
            sources: ["configured"],
            gatedAuthorized: true,
            gatedBalance: 0n,
            noteBalance: null,
            blendUnavailable: "position read failed",
          }),
        ],
      }),
    );
    expect(unknown.holders).toHaveLength(1);
    expect(unknown.holders[0]?.balances.note.value).toBeNull();
    expect(unknown.holders[0]?.blendExposure.status).toBe("unavailable");
    expect(unknown.coverage.complete).toBe(false);
    expect(unknown.coverage.missingEvidence.join(" ")).toMatch(/NOTE balance read failed/);
    expect(unknown.coverage.missingEvidence.join(" ")).toMatch(/Blend position read failed/);
    const noteOnly = buildReconciliationReport(
      baseData({
        holders: [
          holderRead({
            address,
            sources: ["configured"],
            gatedAuthorized: true,
            gatedBalance: 0n,
            noteBalance: null,
          }),
        ],
      }),
    );
    expect(noteOnly.holders).toHaveLength(1);
    expect(noteOnly.coverage.missingEvidence.join(" ")).toMatch(/NOTE balance read failed/);
    expect(noteOnly.coverage.missingEvidence.join(" ")).not.toMatch(
      /Blend position read failed/,
    );
    const blendOnly = buildReconciliationReport(
      baseData({
        holders: [
          holderRead({
            address,
            sources: ["configured"],
            gatedAuthorized: true,
            gatedBalance: 0n,
            noteBalance: 0n,
            blendUnavailable: "position read failed",
          }),
        ],
      }),
    );
    expect(blendOnly.holders).toHaveLength(1);
    expect(blendOnly.coverage.missingEvidence.join(" ")).toMatch(
      /Blend position read failed/,
    );
    expect(blendOnly.coverage.missingEvidence.join(" ")).not.toMatch(
      /NOTE balance read failed/,
    );
    const debtOnly = buildReconciliationReport(
      baseData({
        holders: [
          holderRead({
            address,
            sources: ["configured"],
            gatedAuthorized: true,
            gatedBalance: 0n,
            noteBalance: 0n,
            debtTokens: ONE,
            debt: ONE * 50n,
          }),
        ],
      }),
    );
    expect(debtOnly.holders).toHaveLength(1);
    expect(debtOnly.holders[0]?.blendExposure).toMatchObject({
      status: "ok",
      debtTokens: ONE,
      debt: ONE * 50n,
    });
    const collateralTokensOnly = buildReconciliationReport(
      baseData({
        holders: [
          holderRead({
            address,
            sources: ["configured"],
            gatedAuthorized: true,
            gatedBalance: 0n,
            noteBalance: 0n,
            noteCollateralTokens: 1n,
            noteCollateral: 0n,
          }),
        ],
      }),
    );
    expect(collateralTokensOnly.holders).toHaveLength(1);
    expect(collateralTokensOnly.holders[0]?.blendExposure).toMatchObject({
      status: "ok",
      noteCollateralTokens: 1n,
      noteCollateral: 0n,
    });
    const knownZero = buildReconciliationReport(
      baseData({
        holders: [
          holderRead({
            address,
            sources: ["configured"],
            gatedAuthorized: true,
            gatedBalance: 0n,
            noteBalance: 0n,
          }),
        ],
      }),
    );
    expect(knownZero.holders).toEqual([]);
  });

  it("records failed cover and escrow sender authorization reads as missing evidence", () => {
    const coverHolder = account(80);
    const request = coverRequestedEnvelope({
      holder: coverHolder,
      amount: ONE * 100n,
      minPayout: 0n,
      readyLedger: 50,
      ledger: 100,
      closedAt: "2026-12-20T10:00:00Z",
    });
    const coverFailure = buildReconciliationReport(
      baseData({
        snapshot: point(200, "2026-12-20T10:02:00Z"),
        cover: {
          pooledNotes: ONE * 500n,
          pooledGated: ONE * 400n,
          pendingNotes: ONE * 100n,
          gatedBalance: ONE * 400n,
          gatedAuthorized: { value: null, error: "cover auth rpc failed" },
        },
        holders: [
          holderRead({
            address: coverHolder,
            sources: ["cover_event"],
            gatedAuthorized: true,
            noteRegistered: true,
          }),
        ],
        events: {
          cover: [decodeCoverEvent(request, COVER) as CoverEvent],
          escrows: [],
          gatedTransfers: [],
          cashTransfers: [],
        },
        pendingRedeemRequests: [
          {
            holder: coverHolder,
            amount: ONE * 100n,
            minPayout: 0n,
            readyLedger: 50,
          },
        ],
      }),
    );
    const coverPending = coverFailure.market.pendingRedeemRequests[0];
    expect(coverPending?.status).toBe("conditional");
    expect(coverPending?.detail).toMatch(/unknown authorization/);
    expect(coverFailure.coverage.consistent).toBe(true);
    expect(coverFailure.coverage.complete).toBe(false);
    expect(coverFailure.coverage.missingEvidence.join(" ")).toMatch(
      new RegExp(`cover ${COVER} GATED authorization read failed: cover auth rpc failed`),
    );
    expect(coverFailure.coverage.missingEvidence.join(" ")).not.toMatch(
      /holder .* GATED authorization read failed/,
    );

    const borrower = account(81);
    const buyer = account(82);
    const escrow = escrowAddressForCounter(COVER, 44, PASS);
    const escrowFailure = buildReconciliationReport(
      baseData({
        loans: [
          loanRead({
            escrow,
            borrower,
            buyer,
            status: "Settled",
            gatedBalance: ONE * 1000n,
            cashBalance: ONE * 50n,
            escrowAuthorized: null,
            escrowAuthorizedError: "escrow auth rpc failed",
          }),
        ],
        holders: [
          holderRead({ address: buyer, sources: ["loan_party"], gatedAuthorized: true }),
        ],
      }),
    );
    const loan = escrowFailure.loans[0];
    expect(loan?.pendingClaims.buyer.gatedStatus).toBe("conditional");
    expect(loan?.pendingClaims.buyer.cashStatus).toBe("available");
    expect(escrowFailure.coverage.consistent).toBe(true);
    expect(escrowFailure.coverage.complete).toBe(false);
    expect(escrowFailure.coverage.missingEvidence.join(" ")).toMatch(
      new RegExp(`escrow ${escrow} GATED authorization read failed: escrow auth rpc failed`),
    );
    expect(escrowFailure.coverage.missingEvidence.join(" ")).not.toMatch(
      /holder .* GATED authorization read failed/,
    );
  });

  it("uses one capped GATED backing estimate and flags conflicting backing observations", () => {
    const holder = account(83);
    const request = coverRequestedEnvelope({
      holder,
      amount: ONE * 100n,
      minPayout: 0n,
      readyLedger: 100,
      ledger: 50,
      closedAt: "2026-12-20T10:00:00Z",
    });
    const report = buildReconciliationReport(
      baseData({
        snapshot: point(200, "2026-12-20T10:02:00Z"),
        cover: {
          pooledNotes: ONE * 500n,
          pooledGated: ONE * 400n,
          pendingNotes: ONE * 100n,
          gatedBalance: ONE * 200n,
          gatedAuthorized: { value: true, error: null },
        },
        holders: [
          holderRead({
            address: holder,
            sources: ["cover_event"],
            gatedAuthorized: true,
            noteRegistered: true,
            noteBalance: ONE * 100n,
          }),
        ],
        events: {
          cover: [decodeCoverEvent(request, COVER) as CoverEvent],
          escrows: [],
          gatedTransfers: [],
          cashTransfers: [],
        },
        pendingRedeemRequests: [
          { holder, amount: ONE * 100n, minPayout: 0n, readyLedger: 100 },
        ],
      }),
    );
    const pending = report.market.pendingRedeemRequests[0];
    expect(pending?.ready).toBe(true);
    expect(pending?.estimatedPayout).toBe(ONE * 40n);
    const holderReport = report.holders.find((entry) => entry.address === holder);
    expect(holderReport?.redemptionEpisodes[0]).toMatchObject({
      status: "pending",
      ready: true,
      estimatedPayout: ONE * 40n,
    });
    expect(
      holderReport?.pendingClaims.find((claim) => claim.kind === "redemption_request"),
    ).toMatchObject({ amount: ONE * 40n });
    expect(holderReport?.indirectNoteExposure.estimatedProRataGated).toBe(ONE * 40n);
    expect(report.coverage.consistent).toBe(false);
    expect(report.coverage.complete).toBe(false);
    expect(report.coverage.inconsistencies.join(" ")).toMatch(
      /backing observations conflict/,
    );
  });

  it("distinguishes storage-backed pending requests from unmatched outcome events", () => {
    const holder = account(84);
    const report = buildReconciliationReport(
      baseData({
        cover: {
          pooledNotes: ONE * 500n,
          pooledGated: ONE * 400n,
          pendingNotes: ONE * 100n,
          gatedBalance: ONE * 400n,
          gatedAuthorized: { value: true, error: null },
        },
        holders: [
          holderRead({
            address: holder,
            sources: ["configured"],
            gatedAuthorized: true,
          }),
        ],
        pendingRedeemRequests: [
          {
            holder,
            amount: ONE * 100n,
            minPayout: ONE * 10n,
            readyLedger: 500,
          },
        ],
      }),
    );
    const episode = report.holders[0]?.redemptionEpisodes[0];
    expect(episode).toMatchObject({
      status: "pending",
      requestEvidence: "missing",
      amount: ONE * 100n,
      minPayout: ONE * 10n,
      readyLedger: 500,
    });
    const missing = report.coverage.missingEvidence.join(" ");
    expect(missing).toMatch(
      /redemption request for holder .* has no matching redeem_requested event; request timestamp and transaction hash are unknown \(amount, min payout and ready ledger are read from cover storage\)/,
    );
    expect(missing).not.toMatch(
      /redemption pending for holder .* request amount, min payout, ready ledger and request time are unknown/,
    );
  });

  it("sanitizes RPC provider credentials from reports and Markdown", () => {
    const report = buildReconciliationReport(
      baseData({
        rpcUrl: "https://user:super-secret@rpc.example.com/key-path?token=secret-token",
      }),
    );
    expect(report.rpcUrl).toBe("https://rpc.example.com");
    const json = renderReconciliationJson(report);
    const markdown = renderReconciliationMarkdown(report);
    for (const text of [json, markdown]) {
      expect(text).not.toContain("super-secret");
      expect(text).not.toContain("secret-token");
      expect(text).not.toContain("key-path");
      expect(text).not.toContain("user:");
    }
    expect(markdown).toContain("RPC provider: https://rpc.example.com");
  });

  it("defines generic issuer decisions once and accumulates all related entities", () => {
    const borrowerOne = account(70);
    const buyerOne = account(71);
    const borrowerTwo = account(72);
    const buyerTwo = account(73);
    const escrowOne = escrowAddressForCounter(COVER, 41, PASS);
    const escrowTwo = escrowAddressForCounter(COVER, 42, PASS);
    const report = buildReconciliationReport(
      baseData({
        loans: [
          loanRead({
            escrow: escrowOne,
            borrower: borrowerOne,
            buyer: buyerOne,
            status: "Settled",
            outstanding: ONE * 100n,
          }),
          loanRead({
            escrow: escrowTwo,
            borrower: borrowerTwo,
            buyer: buyerTwo,
            status: "Settled",
            outstanding: ONE * 200n,
          }),
        ],
      }),
    );
    const escrowIncome = report.issuerDecisions.filter(
      (decision) => decision.id === "escrow_income_entitlement",
    );
    expect(escrowIncome).toHaveLength(1);
    expect(escrowIncome[0]?.relatedLoans).toEqual([escrowOne, escrowTwo]);
    expect(escrowIncome[0]?.relatedAddresses).toEqual([
      borrowerOne,
      buyerOne,
      borrowerTwo,
      buyerTwo,
    ]);
    const noteExposure = report.issuerDecisions.filter(
      (decision) => decision.id === "note_indirect_exposure",
    );
    expect(noteExposure).toHaveLength(1);
    expect(noteExposure[0]?.relatedLoans).toEqual([escrowOne, escrowTwo]);
    expect(noteExposure[0]?.relatedAddresses).toEqual([
      borrowerOne,
      buyerOne,
      borrowerTwo,
      buyerTwo,
    ]);
  });

  it("validates extra holders once and preserves their provided source", () => {
    const configured = account(74);
    const provided = account(75);
    const dir = mkdtempSync(path.join(tmpdir(), "keeper-recon-holder-"));
    try {
      const deploymentPath = path.join(dir, "deployment.json");
      writeFileSync(
        deploymentPath,
        JSON.stringify({
          network: "local",
          contracts: { cover: COVER, pool: POOL, gated: GATED, note: NOTE, usdc: CASH },
          redeemers: [configured],
        }),
        "utf8",
      );
      const config = resolveReconciliationConfig(
        { deploymentPath },
        [provided, provided],
        {},
      );
      expect(config.holders).toEqual([configured]);
      expect(config.providedHolders).toEqual([provided]);
      expect(() =>
        resolveReconciliationConfig({ deploymentPath }, ["not-an-address"], {}),
      ).toThrow(/holder entry is not a valid address/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reconciliation output, CLI and configuration", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("writes JSON and Markdown report files with the legal notice in the header", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-recon-"));
    const report = buildReconciliationReport(baseData());
    const paths = writeReconciliationReport(report, tempDir);
    const json = JSON.parse(readFileSync(paths.jsonPath, "utf8")) as {
      legalOwnershipNotice: string;
      schemaVersion: number;
    };
    const markdown = readFileSync(paths.markdownPath, "utf8");
    expect(json.schemaVersion).toBe(1);
    expect(json.legalOwnershipNotice).toBe(LEGAL_OWNERSHIP_NOTICE);
    expect(markdown.split("\n")[0]).toBe("# Transfer-agent reconciliation report");
    expect(markdown).toMatch(/NEVER infer legal ownership from contract balances/);
    expect(markdown).toContain("Issuer decisions required");
    expect(markdown).toContain("Coverage and warnings");
  });

  it("parses reconcile CLI flags while preserving once/watch parsing", () => {
    const parsed = parseArgs([
      "reconcile",
      "--network",
      "local",
      "--deployment",
      "deployments/local.json",
      "--out",
      "reports/recon",
      "--holder",
      RECORDED_HOLDER,
    ]);
    expect(parsed).toEqual({
      mode: "reconcile",
      overrides: { network: "local", deploymentPath: "deployments/local.json" },
      help: false,
      reconcile: { outputDir: "reports/recon", holders: [RECORDED_HOLDER], savedEventsPath: null },
    });
    expect(parseArgs(["once", "--network", "testnet"])).toEqual({
      mode: "once",
      overrides: { network: "testnet" },
      help: false,
    });
    expect(
      parseArgs(["watch", "--network", "testnet", "--interval-ms", "2500"]),
    ).toEqual({
      mode: "watch",
      overrides: { network: "testnet", intervalMs: "2500" },
      help: false,
    });
    expect(parseArgs(["--help"])).toEqual({ mode: null, overrides: {}, help: true });
  });

  it("resolves a deployment file without requiring a keeper secret", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-recon-config-"));
    const deploymentPath = path.join(tempDir, "deployment.json");
    writeFileSync(
      deploymentPath,
      JSON.stringify({
        network: "local",
        rpcUrl: "http://127.0.0.1:8010/soroban/rpc",
        networkPassphrase: PASS,
        contracts: {
          cover: COVER,
          pool: POOL,
          gated: GATED,
          note: NOTE,
          usdc: CASH,
        },
        loans: [],
        redeemers: [RECORDED_HOLDER],
        roles: { borrower: BORROWER_REPAID },
      }),
      "utf8",
    );
    const config = resolveReconciliationConfig({ deploymentPath }, [account(41)], {});
    expect(config.cover).toBe(COVER);
    expect(config.note).toBe(NOTE);
    expect(config.cash).toBe(CASH);
    expect(config.holders).toContain(RECORDED_HOLDER);
    expect(config.holders).toContain(BORROWER_REPAID);
    expect(config.holders).not.toContain(account(41));
    expect(config.providedHolders).toEqual([account(41)]);
    expect(config.network).toBe("local");
    const result = await runReconcileCli(
      {
        mode: "reconcile",
        overrides: { deploymentPath },
        outputDir: null,
        holders: [],
        help: true,
      },
      {},
    );
    expect(result).toBeNull();
  });
});
