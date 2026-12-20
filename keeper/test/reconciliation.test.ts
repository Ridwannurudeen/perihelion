import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Address, Contract, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli";
import { escrowAddressForCounter } from "../src/discovery";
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
  gatedAuthorized: boolean;
  gatedBalance?: bigint;
  noteBalance?: bigint;
  noteRegistered?: boolean;
  noteCollateralTokens?: bigint;
  noteCollateral?: bigint;
  debtTokens?: bigint;
  debt?: bigint;
}): RawHolderRead {
  return {
    address: params.address,
    sources: params.sources,
    gatedBalance: { value: params.gatedBalance ?? 0n, error: null },
    gatedAuthorized: { value: params.gatedAuthorized, error: null },
    noteBalance: { value: params.noteBalance ?? 0n, error: null },
    noteRegistered: params.noteRegistered ?? false,
    noteRegisteredError: null,
    blend: {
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
  escrowAuthorized?: boolean;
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
    escrowAuthorized: { value: params.escrowAuthorized ?? true, error: null },
  };
}

function baseData(overrides: Partial<ReconciliationData> = {}): ReconciliationData {
  return {
    generatedAt: "2026-12-20T16:30:00.000Z",
    network: "local",
    rpcUrl: "http://localhost:8000/soroban/rpc",
    contracts: { cover: COVER, pool: POOL, gated: GATED, note: NOTE, cash: CASH },
    snapshot: point(20000, "2026-12-20T16:30:00Z"),
    health: { oldestLedger: 7, latestLedger: 20000 },
    eventWarnings: [],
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
      ledger: 101,
      closedAt: "2026-12-20T10:01:00Z",
      from: POOL,
      to: borrower,
      amount: ONE * 850n,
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
    expect(loan.sharedCoverCustody.timeInSharedCustodyToSnapshot?.duration.ledgers).toBe(
      600,
    );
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
    expect(buyerHolder?.pendingClaims.map((claim) => claim.kind)).toContain("buyer_claim");
    expect(buyerHolder?.issuerDecisionIds).toContain(
      `authorize_recipient:buyer:${escrow}`,
    );
    const borrowerHolder = report.holders.find((entry) => entry.address === borrower);
    expect(borrowerHolder?.pendingClaims.map((claim) => claim.kind)).toContain(
      "borrower_withdraw_gated",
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
    expect(pending.readyLedger).toBe(17_860);
    expect(pending.estimatedPayout).toBe(9_990_000_000n);
    expect(pending.requestPoint?.ledger).toBe(580);
    const holder = report.holders.find((entry) => entry.address === RECORDED_HOLDER);
    if (!holder) throw new Error("missing recorded holder");
    expect(holder.roles).toContain("redeemer");
    expect(holder.pendingRedemption?.estimatedPayout).toBe(9_990_000_000n);
    expect(holder.pendingClaims.map((claim) => claim.kind)).toContain(
      "redemption_request",
    );
    expect(holder.redemptionEpisodes).toHaveLength(1);
    const episode = holder.redemptionEpisodes[0];
    if (!episode) throw new Error("missing pending episode");
    expect(episode.status).toBe("pending");
    expect(episode.timeInSharedCoverCustody?.duration.ledgers).toBe(5);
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
    expect(history.timeInSharedCoverCustody?.duration.ledgers).toBe(17_300);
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
    expect(holder.redemptionEpisodes[0]?.cancelled?.point.ledger).toBe(587);
    expect(holder.redemptionEpisodes[0]?.timeInSharedCoverCustody?.duration.ledgers).toBe(
      7,
    );
    expect(holder.finalDeliveries).toEqual([]);
    expect(holder.indirectNoteExposure.totalNoteExposure).toBe(ONE * 1000n);
    expect(holder.indirectNoteExposure.estimatedProRataGated).toBe(ONE * 1000n);
    expect(holder.issuerDecisionIds).toContain("note_indirect_exposure");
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
      reconcile: { outputDir: "reports/recon", holders: [RECORDED_HOLDER] },
    });
    expect(parseArgs(["once", "--network", "testnet"])).toEqual({
      mode: "once",
      overrides: { network: "testnet" },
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
    expect(config.holders).toContain(account(41));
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
