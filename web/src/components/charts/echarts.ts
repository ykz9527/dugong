import * as echarts from 'echarts/core'
import { BarChart, CustomChart, LineChart, SankeyChart, ScatterChart } from 'echarts/charts'
import { GridComponent, MarkLineComponent, MarkPointComponent, TooltipComponent } from 'echarts/components'
import { LabelLayout, UniversalTransition } from 'echarts/features'
import { SVGRenderer } from 'echarts/renderers'

// Only what the console draws: the whole library is three times this.
echarts.use([
    BarChart, CustomChart, LineChart, SankeyChart, ScatterChart,
    GridComponent, MarkLineComponent, MarkPointComponent, TooltipComponent,
    LabelLayout, UniversalTransition, SVGRenderer
])

export { echarts }
