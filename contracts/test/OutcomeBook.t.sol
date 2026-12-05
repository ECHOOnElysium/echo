// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../src/OutcomeBook.sol";
import "../src/MirrorOracle.sol";
import "../src/MockUSDC.sol";

interface Vm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
    function warp(uint256) external;
}

contract OutcomeBookTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    MockUSDC usdc;
    MirrorOracle oracle;
    OutcomeBook book;
    address constant ARB = address(0xA4B);
    address constant SINK = address(0x51);
    address constant A = address(0xA11CE);
    address constant B = address(0xB0B);
    address constant C = address(0xCA401);
    address constant D = address(0xDA7E);
    uint64 constant M = 593_99; // a Hyperliquid outcome id
    uint64 constant S = 1_000_000; // one share
    uint256 constant U = 1_000_000; // one USDC
    uint256 constant BOND = 100 * U;

    function setUp() public {
        usdc = new MockUSDC();
        oracle = new MirrorOracle(address(usdc), BOND, 2 hours, 3 days, ARB, SINK);
        book = new OutcomeBook(address(usdc), address(oracle), SINK, 100);
        address[4] memory who = [A, B, C, D];
        for (uint256 i = 0; i < 4; i++) {
            usdc.mint(who[i], 1_000_000 * U);
            vm.startPrank(who[i]);
            usdc.approve(address(book), type(uint256).max);
            usdc.approve(address(oracle), type(uint256).max);
            vm.stopPrank();
        }
    }

    // ---- helpers
    function place(address who, bool isBid, bool useShares, uint16 price, uint64 amount) internal returns (uint64 id, uint64 filled) {
        vm.prank(who);
        return book.place(M, isBid, useShares, price, amount, 0, 50);
    }

    function solvent() internal view {
        require(usdc.balanceOf(address(book)) == book.totalCash() + book.totalBacking() + book.totalLocked(), "book is not solvent");
        (uint16 bid, uint16 ask) = book.best(M);
        require(bid == 0 || ask == 0 || bid < ask, "book is crossed");
    }

    function sh(address who, uint8 side) internal view returns (uint256) {
        return book.sharesOf(M, side, who);
    }

    function settle(uint32 value) internal {
        vm.prank(D);
        oracle.report(M, value);
        vm.warp(block.timestamp + 2 hours);
        oracle.finalize(M);
    }

    // ---- the four ways two orders meet
    function testTwoBuyersMintAPair() public {
        uint256 a0 = usdc.balanceOf(A);
        uint256 b0 = usdc.balanceOf(B);
        (uint64 id,) = place(A, true, false, 600, 10 * S); // A bids 0.60 for side 0
        require(id == 1 && usdc.balanceOf(A) == a0 - 6 * U && book.totalLocked() == 6 * U, "bid locked");
        (, uint64 filled) = place(B, false, false, 600, 10 * S); // B buys side 1 at 0.40
        require(filled == 10 * S, "filled");
        require(sh(A, 0) == 10 * S && sh(B, 1) == 10 * S && sh(A, 1) == 0 && sh(B, 0) == 0, "shares");
        // fee: 1% of min(0.6, 0.4) per share = 0.004 * 10
        require(usdc.balanceOf(B) == b0 - 4 * U - 40_000, "taker paid cost and fee");
        require(book.cash(SINK) == 40_000 && book.totalBacking() == 10 * U && book.totalLocked() == 0, "accounting");
        (uint128 backing, uint128 volume, uint64 trades, uint16 last, bool listed) = book.markets(M);
        require(backing == 10 * U && volume == 4 * U && trades == 1 && last == 600 && listed, "market");
        require(book.marketCount() == 1 && book.marketsPage(0, 10)[0] == M && book.marketsPage(5, 10).length == 0, "listed once");
        solvent();
    }

    function testSharesChangeHands() public {
        vm.prank(A);
        book.split(M, 20 * S);
        place(A, false, true, 700, 20 * S); // A offers side 0 at 0.70
        uint256 b0 = usdc.balanceOf(B);
        (, uint64 filled) = place(B, true, false, 750, 5 * S); // B lifts, trades at the resting 0.70
        require(filled == 5 * S && sh(B, 0) == 5 * S, "bought");
        require(usdc.balanceOf(B) == b0 - 3_500_000 - 15_000, "paid 0.70 plus fee on 0.30");
        require(book.cash(A) == 3_500_000, "maker credited");
        // and the mirror image: side 1 for sale, bought with USDC
        place(A, true, true, 300, 20 * S); // A sells side 1 at 0.70 (a bid for side 0 at 0.30)
        (, filled) = place(C, false, false, 300, 4 * S); // C buys side 1 at 0.70
        require(filled == 4 * S && sh(C, 1) == 4 * S && book.cash(A) == 3_500_000 + 2_800_000, "side 1 sold");
        solvent();
    }

    function testTwoSellersBurnAPair() public {
        vm.prank(A);
        book.split(M, 10 * S);
        vm.prank(A);
        book.transferShares(M, 1, B, 10 * S);
        place(A, false, true, 550, 10 * S); // A sells side 0 at 0.55
        (, uint64 filled) = place(B, true, true, 550, 10 * S); // B sells side 1 at 0.45
        require(filled == 10 * S && book.totalBacking() == 0, "burned");
        require(book.cash(A) == 5_500_000 && book.cash(B) == 4_500_000 - 45_000, "both paid, taker less fee");
        solvent();
    }

    function testPriceTimePriorityAndImprovement() public {
        place(A, false, false, 620, 3 * S);
        place(B, false, false, 600, 3 * S);
        place(C, false, false, 600, 3 * S);
        uint256 d0 = usdc.balanceOf(D);
        (uint64 id, uint64 filled) = place(D, true, false, 610, 7 * S);
        // takes B then C at 0.60, cannot reach A at 0.62, the last share rests at 0.61
        require(filled == 6 * S && id != 0 && sh(B, 1) == 3 * S && sh(C, 1) == 3 * S && sh(A, 1) == 0, "priority");
        require(usdc.balanceOf(D) == d0 - 3_600_000 - 24_000 - 610_000, "paid resting prices");
        (uint16 bid, uint16 ask) = book.best(M);
        require(bid == 610 && ask == 620, "best");
        (uint16[] memory px, uint128[] memory tot) = book.depth(M, false, 5);
        require(px.length == 1 && px[0] == 620 && tot[0] == 3 * S, "depth");
        solvent();
    }

    function testCancelRefundsExactly() public {
        uint256 a0 = usdc.balanceOf(A);
        (uint64 id,) = place(A, true, false, 333, 9 * S);
        (uint64 id2,) = place(A, false, false, 900, 9 * S);
        require(book.ordersOf(A).length == 2, "two orders");
        vm.prank(B);
        vm.expectRevert(bytes("not your order"));
        book.cancel(id);
        uint64[] memory ids = new uint64[](2);
        ids[0] = id;
        ids[1] = id2;
        vm.prank(A);
        book.cancelMany(ids);
        uint256 c = book.cash(A);
        vm.prank(A);
        book.withdraw(c);
        require(usdc.balanceOf(A) == a0 && book.ordersOf(A).length == 0 && book.totalLocked() == 0, "refunded");
        (uint16 bid, uint16 ask) = book.best(M);
        require(bid == 0 && ask == 0, "empty");
        solvent();
    }

    function testFlagsAndLimits() public {
        place(A, false, false, 600, 5 * S);
        vm.prank(B);
        vm.expectRevert(bytes("would trade"));
        book.place(M, true, false, 600, S, 2, 50);
        vm.prank(B);
        (uint64 id, uint64 filled) = book.place(M, true, false, 600, 8 * S, 1, 50); // IOC: fills 5, rests nothing
        require(id == 0 && filled == 5 * S && book.ordersOf(B).length == 0, "ioc");
        vm.prank(B);
        vm.expectRevert(bytes("price"));
        book.place(M, true, false, 1000, S, 0, 50);
        vm.prank(B);
        vm.expectRevert(bytes("amount"));
        book.place(M, true, false, 500, S + 1, 0, 50);
        vm.prank(B);
        vm.expectRevert(bytes("amount"));
        book.place(M, true, false, 500, S / 2, 0, 50);
        // an order that runs out of fills while still crossing does not rest and cross the book
        place(A, false, false, 400, S);
        place(A, false, false, 410, S);
        vm.prank(C);
        (id, filled) = book.place(M, true, false, 450, 2 * S, 0, 1);
        require(id == 0 && filled == S, "bounded");
        solvent();
    }

    function testSettlementPaysWinnersAndStopsTrading() public {
        place(A, true, false, 600, 10 * S);
        place(B, false, false, 600, 10 * S);
        (uint64 open,) = place(C, true, false, 100, 5 * S);
        vm.prank(D);
        oracle.report(M, 1_000_000);
        vm.prank(A);
        vm.expectRevert(bytes("settling"));
        book.place(M, true, false, 500, S, 0, 50);
        vm.prank(A);
        vm.expectRevert(bytes("not final"));
        book.redeem(M);
        vm.warp(block.timestamp + 2 hours);
        oracle.finalize(M);
        vm.prank(A);
        require(book.redeem(M) == 10 * U, "winner paid in full");
        vm.prank(B);
        require(book.redeem(M) == 0, "loser paid nothing");
        vm.prank(C);
        book.cancel(open); // resting orders can always be taken back
        require(book.cash(C) == 500_000 && book.totalBacking() == 0 && book.totalLocked() == 0, "closed out");
        solvent();
    }

    function testScalarSettlement() public {
        place(A, true, false, 500, 3 * S);
        place(B, false, false, 500, 3 * S);
        settle(327_500); // Hyperliquid settleFraction 0.3275
        vm.prank(A);
        require(book.redeem(M) == 982_500, "side 0 gets 0.3275 a share");
        vm.prank(B);
        require(book.redeem(M) == 2_017_500, "side 1 gets 0.6725 a share");
        require(book.totalBacking() == 0, "all paid");
        solvent();
    }

    function testMergeAfterSettlement() public {
        vm.prank(A);
        book.split(M, 4 * S);
        settle(0);
        vm.prank(A);
        book.merge(M, 4 * S);
        require(book.cash(A) == 4 * U && book.totalBacking() == 0, "merged");
        vm.prank(A);
        vm.expectRevert(bytes("settling"));
        book.split(M, S);
    }

    // ---- oracle
    function testOracleChallengeAndRuling() public {
        vm.prank(A);
        oracle.report(M, 0); // wrong
        vm.prank(B);
        vm.expectRevert(bytes("same value"));
        oracle.challenge(M, 0);
        vm.prank(B);
        oracle.challenge(M, 1_000_000);
        vm.expectRevert(bytes("not reported"));
        oracle.finalize(M);
        vm.prank(C);
        vm.expectRevert(bytes("arbiter only"));
        oracle.rule(M, 0);
        vm.prank(ARB);
        oracle.rule(M, 1_000_000);
        (bool fin, uint32 v) = oracle.result(M);
        require(fin && v == 1_000_000 && oracle.owed(B) == 2 * BOND && oracle.owed(A) == 0, "challenger wins both bonds");
        uint256 b0 = usdc.balanceOf(B);
        vm.prank(B);
        oracle.collect();
        require(usdc.balanceOf(B) == b0 + 2 * BOND && usdc.balanceOf(address(oracle)) == 0, "collected");
        vm.prank(ARB);
        vm.expectRevert(bytes("not challenged"));
        oracle.rule(M, 0); // final values never change
        vm.prank(A);
        vm.expectRevert(bytes("already reported"));
        oracle.report(M, 0);
    }

    function testOracleWindowAndTimeout() public {
        vm.prank(A);
        oracle.report(M, 1_000_000);
        vm.expectRevert(bytes("window open"));
        oracle.finalize(M);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(B);
        vm.expectRevert(bytes("window closed"));
        oracle.challenge(M, 0);
        oracle.finalize(M);
        require(oracle.owed(A) == BOND, "bond back");
        // a second market: challenged, arbiter silent
        vm.prank(A);
        oracle.report(7, 1_000_000);
        vm.prank(B);
        oracle.challenge(7, 0);
        vm.expectRevert(bytes("ruling period open"));
        oracle.timeout(7);
        vm.warp(block.timestamp + 3 days);
        vm.prank(ARB);
        vm.expectRevert(bytes("ruling period over"));
        oracle.rule(7, 0);
        oracle.timeout(7);
        (bool fin, uint32 v) = oracle.result(7);
        require(fin && v == 500_000 && oracle.owed(A) == 2 * BOND && oracle.owed(B) == BOND, "half, bonds returned");
        // neither party right: bonds go to the sink
        vm.prank(A);
        oracle.report(8, 0);
        vm.prank(B);
        oracle.challenge(8, 1_000_000);
        vm.prank(ARB);
        oracle.rule(8, 250_000);
        require(oracle.owed(SINK) == 2 * BOND, "sink");
        vm.prank(A);
        vm.expectRevert(bytes("value"));
        oracle.report(9, 1_000_001);
    }

    function testOracleDismissPrematureReport() public {
        vm.prank(A);
        oracle.report(M, 1_000_000); // Hyperliquid has not settled yet
        vm.prank(B);
        oracle.challenge(M, 0);
        vm.prank(C);
        vm.expectRevert(bytes("arbiter only"));
        oracle.dismiss(M);
        vm.prank(ARB);
        oracle.dismiss(M);
        (bool fin,) = oracle.result(M);
        require(!fin && oracle.owed(B) == 2 * BOND, "erased, challenger paid");
        place(A, true, false, 500, S); // trading is open again
        vm.prank(C);
        oracle.report(M, 0); // and it can be reported again
    }

    // ---- random trading: the book stays solvent, never crosses, and pays out to the last unit
    function testFuzzRandomTrading(uint256 seed) public {
        address[4] memory who = [A, B, C, D];
        uint256 start;
        for (uint256 i = 0; i < 4; i++) start += usdc.balanceOf(who[i]);
        for (uint256 i = 0; i < 70; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            address w = who[seed % 4];
            uint256 act = (seed >> 8) % 10;
            uint16 price = uint16(1 + ((seed >> 16) % 999));
            if ((seed >> 15) & 1 == 1) price = uint16(400 + ((seed >> 16) % 200)); // cluster so orders meet
            uint64 amount = uint64(1 + ((seed >> 40) % 40)) * S + uint64((seed >> 60) % 1000) * 1000;
            bool isBid = (seed >> 80) & 1 == 1;
            if (act <= 4) {
                vm.prank(w);
                book.place(M, isBid, false, price, amount, uint8((seed >> 90) % 2), uint16(1 + ((seed >> 100) % 6)));
            } else if (act <= 6) {
                uint256 have = sh(w, isBid ? 1 : 0);
                if (have >= S) {
                    uint64 amt = uint64(have > amount ? amount : have);
                    amt -= amt % 1000;
                    vm.prank(w);
                    book.place(M, isBid, true, price, amt, 0, uint16(1 + ((seed >> 100) % 6)));
                }
            } else if (act == 7) {
                uint64[] memory ids = book.ordersOf(w);
                if (ids.length > 0) {
                    vm.prank(w);
                    book.cancel(ids[(seed >> 110) % ids.length]);
                }
            } else if (act == 8) {
                vm.prank(w);
                book.split(M, amount);
            } else {
                uint256 a = sh(w, 0);
                uint256 b = sh(w, 1);
                uint256 m = a < b ? a : b;
                if (m > 0) {
                    vm.prank(w);
                    book.merge(M, m);
                }
            }
            solvent();
        }
        // shares outstanding (held plus resting in share-funded orders) equal the backing on both sides
        uint256[2] memory out;
        for (uint256 i = 0; i < 4; i++) {
            out[0] += sh(who[i], 0);
            out[1] += sh(who[i], 1);
            uint64[] memory ids = book.ordersOf(who[i]);
            for (uint256 j = 0; j < ids.length; j++) {
                (, uint64 amt,, bool isBid, bool shares,,,,) = book.orders(ids[j]);
                if (shares) out[isBid ? 1 : 0] += amt;
            }
        }
        require(out[0] == book.totalBacking() && out[1] == book.totalBacking(), "shares do not match backing");
        // wind down: cancel everything, settle, redeem, withdraw
        for (uint256 i = 0; i < 4; i++) {
            uint64[] memory ids = book.ordersOf(who[i]);
            if (ids.length > 0) {
                vm.prank(who[i]);
                book.cancelMany(ids);
            }
        }
        require(book.totalLocked() == 0, "locks remain");
        settle(uint32(seed % 1_000_001));
        uint256 end;
        for (uint256 i = 0; i < 4; i++) {
            if (sh(who[i], 0) + sh(who[i], 1) > 0) {
                vm.prank(who[i]);
                book.redeem(M);
            }
            uint256 c = book.cash(who[i]);
            if (c > 0) {
                vm.prank(who[i]);
                book.withdraw(c);
            }
            end += usdc.balanceOf(who[i]);
        }
        uint256 fees = book.cash(SINK);
        solvent();
        // every dollar that went in came out, apart from fees and rounding dust left as backing
        require(book.totalCash() == fees, "cash remains");
        require(start == end + fees + book.totalBacking() + oracle.owed(D) && oracle.owed(D) == BOND, "money was created or lost");
        require(book.totalBacking() <= 8, "more than rounding dust left behind");
    }
}
