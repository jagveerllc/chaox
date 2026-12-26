using Chaox.Application.Sweeps;
using Xunit;

namespace Chaox.Application.Tests.Sweeps;

/// <summary>
/// Fair sharing of a workspace's <c>concurrent_cloud_runs</c>: sweeps leave one slot free (when there are two or more)
/// so a person can still start a run, share the rest evenly, and never start more than is free.
/// </summary>
public sealed class SweepPlannerTests
{
    [Fact]
    public void WithoutALimit_EachSweepRunsUpToItsCap()
    {
        Assert.Equal([8, 5], SweepPlanner.Allowances(null, 3, [0, 3], perSweep: 8));
    }

    [Fact]
    public void ASweepAlone_LeavesOneSlotFree()
    {
        Assert.Equal([3], SweepPlanner.Allowances(4, 0, [0], perSweep: 8));
        Assert.Equal([0], SweepPlanner.Allowances(4, 3, [3], perSweep: 8));
    }

    [Fact]
    public void OtherRuns_TakeTheirSlots_AndOneStaysFree()
    {
        // A person's run is going: the sweep may hold 2 of 4, so one is still free for another run.
        Assert.Equal([2], SweepPlanner.Allowances(4, 1, [0], perSweep: 8));
        // Two of the person's runs: the sweep winds down to one.
        Assert.Equal([0], SweepPlanner.Allowances(4, 4, [2], perSweep: 8));
    }

    [Fact]
    public void WithOneSlot_ASweepUsesIt_OnlyWhenNothingElseRuns()
    {
        Assert.Equal([1], SweepPlanner.Allowances(1, 0, [0], perSweep: 8));
        Assert.Equal([0], SweepPlanner.Allowances(1, 1, [0], perSweep: 8));
    }

    [Fact]
    public void Sweeps_ShareTheSlotsEvenly_StartingAtTheOldest()
    {
        Assert.Equal([3, 2], SweepPlanner.Allowances(6, 0, [0, 0], perSweep: 8));
        Assert.Equal([1, 1, 0], SweepPlanner.Allowances(3, 0, [0, 0, 0], perSweep: 8));
    }

    [Fact]
    public void ASweepOverItsShare_StartsNothing_AndTheOthersStartOnlyWhatIsFree()
    {
        // The first sweep took all 5 before the second came: the second may start nothing until slots free up.
        Assert.Equal([0, 0], SweepPlanner.Allowances(6, 5, [5, 0], perSweep: 8));
        // One of the first sweep's runs ended: the slot goes to the second.
        Assert.Equal([0, 1], SweepPlanner.Allowances(6, 4, [4, 0], perSweep: 8));
    }

    [Fact]
    public void ThePerSweepCap_Applies_UnderALimit()
    {
        Assert.Equal([2], SweepPlanner.Allowances(100, 0, [0], perSweep: 2));
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public void OneAvailableSlot_RotatesAfterEachAdmission(int slots)
    {
        int[] started = [0, 0, 0];
        for (var i = 0; i < 12; i++)
        {
            var grant = SweepPlanner.Allowances(slots, 0, [0, 0, 0], 8,
                remaining: [20, 20, 20], first: started.Sum() % 3);
            Assert.Equal(1, grant.Sum());
            started[Array.IndexOf(grant, 1)]++;
        }
        Assert.Equal([4, 4, 4], started);
    }

    [Fact]
    public void ShortAndFinishingSweeps_ReturnSpareCapacity()
    {
        Assert.Equal([0, 1, 5], SweepPlanner.Allowances(8, 1, [1, 0, 0], 8, [0, 1, 10]));
        Assert.Equal([1, 1, 2], SweepPlanner.Allowances(5, 0, [0, 0, 0], 8, [1, 1, 100]));
        Assert.Equal([0, 1, 8], SweepPlanner.Allowances(null, 1, [1, 0, 0], 8, [0, 1, 100]));
    }

    [Fact]
    public void Grants_RespectQuotasAndUseEveryAvailableSlot()
    {
        var rng = new Random(42);
        for (var i = 0; i < 1000; i++)
        {
            var count = rng.Next(1, 9);
            var limit = rng.Next(1, 32);
            var cap = rng.Next(1, 16);
            var going = Enumerable.Range(0, count).Select(_ => rng.Next(0, 5)).ToList();
            var remaining = Enumerable.Range(0, count).Select(_ => rng.Next(0, 6)).ToList();
            var active = going.Sum() + rng.Next(0, 6);
            var grants = SweepPlanner.Allowances(limit, active, going, cap, remaining, rng.Next(count));
            var available = Math.Max(0, limit - (limit > 1 ? 1 : 0) - active);
            var capacity = going.Select((busy, k) => Math.Max(0, Math.Min(remaining[k], cap - busy))).ToList();
            Assert.Equal(Math.Min(available, capacity.Sum()), grants.Sum());
            for (var k = 0; k < count; k++)
                Assert.InRange(grants[k], 0, capacity[k]);
        }
    }
}
